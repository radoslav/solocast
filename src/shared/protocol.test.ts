import { describe, expect, test } from "vitest";
import { MAX_MESSAGE_BYTES, PCM_FORMAT } from "./constants.ts";
import { ControlWriteQueue, LineBuffer, MAX_OUTBOUND_BYTES, encodeMessage, parseMessage, serializeMessage, SignalError, utf8Length } from "./protocol.ts";
import { parseServerMessage } from "./message-parser.ts";
import { clientCapabilities, negotiateCapabilities, serverCapabilitiesForProfile } from "./capabilities.ts";
import type { OfferMessage, SignalMessage } from "./messages.ts";

const sessionId = "00000000-0000-4000-8000-000000000001";
const offerId = "10000000-0000-4000-8000-000000000002";
const ids = { sessionId, offerId };

function offer(codec: "opus" | "flac" = "opus"): OfferMessage {
  return {
    v: 1,
    type: "offer",
    ...ids,
    codec,
    format: PCM_FORMAT,
    ...(codec === "opus" ? { opus: { profile: "20-280" } } : {}),
    sdp: "v=0",
  };
}

describe("LineBuffer", () => {
  test("splits lines and keeps eos across chunks and FIN", () => {
    const raw = Buffer.from(encodeMessage({ v: 1, type: "eos", ...ids }));
    const lines = new LineBuffer();
    const first = lines.push(raw.subarray(0, 5));
    const second = lines.push(raw.subarray(5));
    const tail = lines.finish();
    expect([...first, ...second, ...tail].map(parseMessage)).toEqual([{ v: 1, type: "eos", ...ids }]);

    const partial = new LineBuffer();
    const text = JSON.stringify({ v: 1, type: "eos", ...ids });
    expect(partial.push(Buffer.from(text))).toEqual([]);
    expect(partial.finish().map(parseMessage)).toEqual([{ v: 1, type: "eos", ...ids }]);
  });

  test("accepts empty lines, CRLF and exactly 64 KiB", () => {
    const payload = "x".repeat(MAX_MESSAGE_BYTES - 80);
    const exact = JSON.stringify({ v: 1, type: "error", code: "x", fatal: false, message: payload });
    const padding = " ".repeat(MAX_MESSAGE_BYTES - Buffer.byteLength(exact));
    const line = `${exact}${padding}\r\n\n`;
    const lines = new LineBuffer();
    expect(Buffer.byteLength(line.slice(0, -3))).toBe(MAX_MESSAGE_BYTES);
    expect(lines.push(Buffer.from(line))).toHaveLength(1);
    const tooLong = new LineBuffer();
    expect(() => tooLong.push(Buffer.from(`${"x".repeat(MAX_MESSAGE_BYTES + 1)}\n`))).toThrow("invalid message");
  });
  test("accepts a maximum-size message one byte at a time", () => {
    const text = "x".repeat(MAX_MESSAGE_BYTES);
    const bytes = Buffer.from(`${text}\n`);
    const lines = new LineBuffer();
    const out: string[] = [];
    for (const byte of bytes) {
      out.push(...lines.push(Buffer.from([byte])));
    }
    expect(out).toEqual([text]);
  });
});

describe("ControlWriteQueue", () => {
  test("queues after backpressure and preserves order on drain", () => {
    const writes: string[] = [];
    let writable = true;
    const queue = new ControlWriteQueue(
      (data) => {
        writes.push(data.toString());
        return writable;
      },
      () => {
        throw new Error("unexpected congestion");
      },
    );
    queue.push(Buffer.from("one"));
    writable = false;
    queue.push(Buffer.from("two"));
    queue.push(Buffer.from("three"));
    queue.push(Buffer.from("four"));
    expect(writes).toEqual(["one", "two"]);
    writable = true;
    queue.drain();
    expect(writes).toEqual(["one", "two", "three", "four"]);
  });

  test("bounds pending output at 1 MiB and stops after congestion", () => {
    let writes = 0;
    let congestions = 0;
    const queue = new ControlWriteQueue(
      () => {
        writes += 1;
        return false;
      },
      () => {
        congestions += 1;
      },
    );
    queue.push(Buffer.alloc(1));
    queue.push(Buffer.alloc(MAX_OUTBOUND_BYTES));
    queue.push(Buffer.alloc(1));
    expect(writes).toBe(1);
    expect(congestions).toBe(1);
    queue.push(Buffer.alloc(1));
    queue.drain();
    expect(writes).toBe(1);
    expect(congestions).toBe(1);
  });
});

describe("draft v1 messages", () => {
  test("round-trips both codec offers without unknown fields", () => {
    for (const codec of ["opus", "flac"] as const) {
      const parsed = parseMessage(JSON.stringify({ ...offer(codec), extra: true }));
      expect(parsed).toEqual(offer(codec));
    }
  });

  test("round-trips correlated answer, active and finished", () => {
    for (const message of [
      { v: 1, type: "answer", ...ids, codec: "opus", opus: { profile: "20-280" }, sdp: "v=0" },
      { v: 1, type: "active", ...ids },
      { v: 1, type: "finished", ...ids },
      { v: 1, type: "replaced", ...ids, bySessionId: sessionId, byOfferId: offerId },
    ] as const) {
      expect(parseMessage(JSON.stringify(message))).toEqual(message);
    }
  });

  test("ignores unknown types only when parsing server messages", () => {
    const unknown = JSON.stringify({ v: 99, type: "future-server", sessionId: "not-a-uuid" });
    expect(parseServerMessage(unknown)).toBeUndefined();

    const unknownClient = JSON.stringify({ v: 1, type: "future-client", ...ids });
    let thrown: unknown;
    try {
      parseMessage(unknownClient);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(SignalError);
    expect(thrown).toMatchObject({ code: "invalid_message" });
  });

  test("still rejects malformed known server messages", () => {
    const malformedAnswer = JSON.stringify({ v: 1, type: "answer", ...ids, codec: "opus", sdp: "" });
    for (const text of ["not json", malformedAnswer]) {
      let thrown: unknown;
      try {
        parseServerMessage(text);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(SignalError);
      expect(thrown).toMatchObject({ code: "invalid_message" });
    }
  });

  test("validates last RTP sequence and timestamp as a pair", () => {
    const eos = { v: 1, type: "eos", ...ids, lastSeq: 65_535, lastTimestamp: 0xffff_ffff };
    expect(parseMessage(JSON.stringify(eos))).toEqual(eos);
    for (const invalid of [
      { lastSeq: 1 },
      { lastTimestamp: 1 },
      { lastSeq: 65_536, lastTimestamp: 0 },
      { lastSeq: 1.5, lastTimestamp: 0 },
      { lastSeq: 1, lastTimestamp: -1 },
    ]) {
      expect(() => parseMessage(JSON.stringify({ v: 1, type: "eos", ...ids, ...invalid }))).toThrow("invalid eos");
    }
  });

  test("requires canonical IDs, codec, format and non-empty SDP", () => {
    for (const message of [
      { ...offer(), sessionId: "session" },
      { ...offer(), offerId: "" },
      { ...offer(), codec: "mp3" },
      { ...offer(), format: { ...PCM_FORMAT, sampleRate: 44_100 } },
      { ...offer(), sdp: "" },
    ]) {
      expect(() => parseMessage(JSON.stringify(message))).toThrow(SignalError);
    }
  });

  test("structured errors keep code and fatality, volume errors are nonfatal", () => {
    const error = { v: 1, type: "error", ...ids, code: "media_failed", fatal: true, message: "bad" };
    expect(parseMessage(JSON.stringify(error))).toEqual(error);
    const profileError = { v: 1, type: "error", code: "unsupported_profile", fatal: true, message: "bad", profile: "10-120" };
    expect(parseMessage(JSON.stringify(profileError))).toEqual(profileError);
    let thrown: unknown;
    try {
      parseMessage('{"v":1,"type":"volume","level":151}');
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(SignalError);
    expect(thrown).toMatchObject({ code: "invalid_volume", fatal: false });
    expect(parseMessage('{"v":1,"type":"volume","level":150,"seq":2}')).toEqual({ v: 1, type: "volume", level: 150, seq: 2 });
    expect(parseMessage('{"v":1,"type":"volume","level":150,"revision":3,"ack":2}')).toEqual({ v: 1, type: "volume", level: 150, revision: 3, ack: 2 });
    expect(() => parseMessage('{"v":1,"type":"volume","level":40}')).toThrow(SignalError);
    expect(() => parseMessage('{"v":1,"type":"volume","level":40,"seq":1,"revision":1}')).toThrow(SignalError);
  });

  test("truncates only outgoing error text", () => {
    const long = "x".repeat(300);
    const encoded = serializeMessage({ v: 1, type: "error", code: "media_failed", fatal: true, message: long });
    expect(JSON.parse(encoded).message).toHaveLength(200);
    expect(parseMessage(JSON.stringify({ v: 1, type: "error", code: "x", fatal: false, message: long }))).toMatchObject({ message: long });
  });

  test("status frames do not take part in a media session", () => {
    const status: SignalMessage[] = [
      { type: "snapshot", lines: ["one"], level: 20, revision: 4 },
      { type: "line", text: "two" },
    ];
    for (const message of status) {
      expect(parseMessage(JSON.stringify(message))).toEqual(message);
    }
  });

  test("parses hello and ready capabilities", () => {
    const hello = {
      v: 1 as const,
      type: "hello" as const,
      capabilities: { codecs: ["opus"], opus: { frameSizes: [20, 10, 5], features: ["nack", "nack"] } },
      token: "secret",
    };
    expect(parseMessage(JSON.stringify(hello))).toEqual({
      ...hello,
      capabilities: { codecs: ["opus"], opus: { frameSizes: [20, 10, 5], features: ["nack"] } },
    });
    const ready = {
      v: 1 as const,
      type: "ready" as const,
      capabilities: { codecs: ["opus"], opus: { profile: "20-280", features: ["nack"] } },
      maxMessageBytes: MAX_MESSAGE_BYTES,
    };
    expect(parseMessage(JSON.stringify(ready))).toEqual(ready);
  });

  test("ignores Opus capabilities for FLAC-only and status-only hellos", () => {
    for (const codecs of [["flac"], []]) {
      const hello = { v: 1, type: "hello", capabilities: { codecs, opus: null } };
      expect(parseMessage(JSON.stringify(hello))).toEqual({
        ...hello,
        capabilities: { codecs },
      });
    }
  });

  test("requires exactly 65536 as the ready message limit", () => {
    for (const maxMessageBytes of [65_535, 65_537]) {
      const text = JSON.stringify({
        v: 1,
        type: "ready",
        capabilities: { codecs: ["opus"], opus: { profile: "20-280", features: [] } },
        maxMessageBytes,
      });
      for (const parse of [parseMessage, parseServerMessage]) {
        let thrown: unknown;
        try {
          parse(text);
        } catch (error) {
          thrown = error;
        }
        expect(thrown).toBeInstanceOf(SignalError);
        expect(thrown).toMatchObject({ code: "invalid_message" });
      }
    }
  });

  test("propagates the Node NACK capability without changing FEC", () => {
    expect(clientCapabilities("opus")).toEqual({ codecs: ["opus"], opus: { frameSizes: [20, 10, 5], features: ["nack", "fec"] } });
    expect(clientCapabilities("opus", false)).toEqual({ codecs: ["opus"], opus: { frameSizes: [20, 10, 5], features: ["fec"] } });
    expect(clientCapabilities("flac", false)).toEqual({ codecs: ["flac"] });
  });

  test("requires nested Opus features and negotiates their intersection", () => {
    const legacy = JSON.stringify({
      v: 1,
      type: "hello",
      capabilities: { codecs: ["opus"], features: ["nack", "fec"], opus: { frameSizes: [20] } },
    });
    expect(() => parseMessage(legacy)).toThrow(SignalError);
    expect(parseMessage(JSON.stringify({ v: 1, type: "hello", capabilities: clientCapabilities("flac") }))).toEqual({
      v: 1,
      type: "hello",
      capabilities: { codecs: ["flac"] },
    });
    const client = clientCapabilities("opus");
    const server = serverCapabilitiesForProfile("20-280");
    expect(negotiateCapabilities(client, server)).toEqual({
      codecs: ["opus"],
      opus: { profile: "20-280", features: ["nack", "fec"] },
    });
    expect(negotiateCapabilities(clientCapabilities("opus", false), server)).toEqual({
      codecs: ["opus"],
      opus: { profile: "20-280", features: ["fec"] },
    });
    expect(negotiateCapabilities({ ...client, opus: { ...client.opus!, frameSizes: [10] } }, server)).toEqual({
      codecs: [],
      opus: { profile: "20-280", features: ["nack", "fec"] },
    });
  });

  test("enforces outgoing UTF-8 byte limits", () => {
    const overhead = utf8Length(JSON.stringify({ type: "line", text: "" }));
    const text = "x".repeat(MAX_MESSAGE_BYTES - overhead);
    const encoded = serializeMessage({ type: "line", text });
    expect(utf8Length(encoded)).toBe(MAX_MESSAGE_BYTES);
    expect(encodeMessage({ type: "line", text }).byteLength).toBe(MAX_MESSAGE_BYTES + 1);
    expect(() => serializeMessage({ type: "line", text: `${text}x` })).toThrow(SignalError);
    expect(() => serializeMessage({ type: "line", text: "🙂".repeat(MAX_MESSAGE_BYTES) })).toThrow(SignalError);
  });

  test("accepts a maximum-size CRLF message split between CR and LF", () => {
    const text = "x".repeat(MAX_MESSAGE_BYTES);
    const bytes = Buffer.from(`${text}\r\n`);
    const lines = new LineBuffer();
    expect(lines.push(bytes.subarray(0, MAX_MESSAGE_BYTES + 1))).toEqual([]);
    expect(lines.push(bytes.subarray(MAX_MESSAGE_BYTES + 1))).toEqual([text]);
  });

  test("rejects malformed UTF-8 instead of replacing it", () => {
    const lines = new LineBuffer();
    const bytes = Buffer.concat([
      Buffer.from('{"x":"'),
      Buffer.from([0xc3, 0x28]),
      Buffer.from('"}\n'),
    ]);
    expect(() => lines.push(bytes)).toThrowError(SignalError);
  });
});
