import { describe, expect, test } from "vitest";
import { FLAC_BLOCK_SAMPLES } from "./constants.ts";
import {
  FLAC_HEADER_BYTES,
  FLAC_MAGIC,
  FLAC_MAX_BLOCK_SAMPLES,
  FLAC_MAX_MESSAGE_BYTES,
  FLAC_MAX_PAYLOAD_BYTES,
  FLAC_MAX_SAMPLE_INDEX,
  FLAC_TYPE_AUDIO,
  FLAC_TYPE_END,
  FLAC_TYPE_INIT,
  decodeFlacFrame,
  encodeFlacFrame,
  sampleIndexFromNumber,
  sampleIndexToNumber,
  validateFlacFrame,
  type FlacFrame,
} from "./flac-channel.ts";

function dataView(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function audioMessage(): Uint8Array {
  return encodeFlacFrame({
    type: "audio",
    sampleIndex: 0n,
    sampleCount: 1,
    payload: new Uint8Array([1, 2, 3]),
  });
}

describe("SCF1 framing", () => {
  test("writes the exact 24-byte little-endian header", () => {
    const encoded = encodeFlacFrame({
      type: "audio",
      sampleIndex: 0x0102_0304_0506_0708n,
      sampleCount: 0x0102,
      payload: new Uint8Array([0xaa, 0xbb]),
    });

    expect(FLAC_MAGIC).toBe("SCF1");
    expect(FLAC_HEADER_BYTES).toBe(24);
    expect(Array.from(encoded)).toEqual([
      0x53, 0x43, 0x46, 0x31,
      FLAC_TYPE_AUDIO, 0, 0, 0,
      0x08, 0x07, 0x06, 0x05, 0x04, 0x03, 0x02, 0x01,
      0x02, 0x01, 0, 0,
      2, 0, 0, 0,
      0xaa, 0xbb,
    ]);
  });

  test("round-trips init, audio, and an exclusive-end frame", () => {
    const frames: FlacFrame[] = [
      {
        type: "init",
        sampleIndex: 0n,
        sampleCount: 0,
        payload: new Uint8Array([0x66, 0x4c, 0x61, 0x43, 1, 2, 3]),
      },
      {
        type: "audio",
        sampleIndex: 0n,
        sampleCount: 2,
        payload: new Uint8Array([9, 8, 7]),
      },
      {
        type: "end",
        sampleIndex: 2n,
        sampleCount: 0,
        payload: new Uint8Array(),
      },
    ];

    for (const frame of frames) {
      expect(decodeFlacFrame(encodeFlacFrame(frame))).toEqual(frame);
    }
    const audio = frames[1];
    const end = frames[2];
    expect(audio?.type).toBe("audio");
    expect(end?.type).toBe("end");
    if (audio && end) {
      expect(end.sampleIndex).toBe(audio.sampleIndex + BigInt(audio.sampleCount));
    }
  });

  test("copies payloads during encoding and decoding", () => {
    const payload = new Uint8Array([1, 2, 3]);
    const encoded = encodeFlacFrame({
      type: "init",
      sampleIndex: 0n,
      sampleCount: 0,
      payload,
    });
    payload[0] = 99;
    expect(encoded[FLAC_HEADER_BYTES]).toBe(1);

    const decoded = decodeFlacFrame(encoded);
    encoded[FLAC_HEADER_BYTES] = 88;
    expect(decoded.payload[0]).toBe(1);
  });

  test("decodes a view with a non-zero byteOffset", () => {
    const message = audioMessage();
    const padded = new Uint8Array(message.length + 2);
    padded.set(message, 1);
    const view = padded.subarray(1, -1);

    expect(view.byteOffset).toBe(1);
    expect(decodeFlacFrame(view).payload).toEqual(new Uint8Array([1, 2, 3]));
  });

  test("round-trips uint64 values beyond the safe Number range", () => {
    for (const sampleIndex of [
      BigInt(Number.MAX_SAFE_INTEGER) + 1n,
      0xfedc_ba98_7654_3210n,
      FLAC_MAX_SAMPLE_INDEX,
    ]) {
      const encoded = encodeFlacFrame({
        type: "end",
        sampleIndex,
        sampleCount: 0,
        payload: new Uint8Array(),
      });
      expect(decodeFlacFrame(encoded).sampleIndex).toBe(sampleIndex);
    }
  });

  test("offers only lossless Number/BIGINT sampleIndex conversions", () => {
    expect(sampleIndexFromNumber(Number.MAX_SAFE_INTEGER)).toBe(9_007_199_254_740_991n);
    expect(sampleIndexToNumber(9_007_199_254_740_991n)).toBe(Number.MAX_SAFE_INTEGER);

    for (const value of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => sampleIndexFromNumber(value)).toThrow(RangeError);
    }
    for (const value of [
      -1n,
      BigInt(Number.MAX_SAFE_INTEGER) + 1n,
      FLAC_MAX_SAMPLE_INDEX + 1n,
    ]) {
      expect(() => sampleIndexToNumber(value)).toThrow(RangeError);
    }
  });
});

describe("SCF1 validation", () => {
  test("rejects short, truncated, trailing, and misdeclared messages", () => {
    expect(() => decodeFlacFrame(new Uint8Array())).toThrow(/^invalid FLAC message length$/);
    expect(() => decodeFlacFrame(new Uint8Array(FLAC_HEADER_BYTES - 1))).toThrow(
      /^invalid FLAC message length$/,
    );
    expect(() => decodeFlacFrame(audioMessage().slice(0, -1))).toThrow(
      /^invalid FLAC message length$/,
    );

    const valid = audioMessage();
    const trailing = new Uint8Array(valid.length + 1);
    trailing.set(valid);
    expect(() => decodeFlacFrame(trailing)).toThrow(/^invalid FLAC message length$/);

    const underdeclared = audioMessage();
    dataView(underdeclared).setUint32(20, 2, true);
    expect(() => decodeFlacFrame(underdeclared)).toThrow(/^invalid FLAC message length$/);

    const overdeclared = audioMessage();
    dataView(overdeclared).setUint32(20, 4, true);
    expect(() => decodeFlacFrame(overdeclared)).toThrow(/^invalid FLAC message length$/);
  });

  test("rejects bad magic and a bad version nibble", () => {
    for (const offset of [0, 3]) {
      const bytes = audioMessage();
      bytes[offset] = (bytes[offset] ?? 0) ^ 0xff;
      expect(() => decodeFlacFrame(bytes)).toThrow(/^invalid FLAC magic\/version$/);
    }
  });

  test("rejects unknown frame types", () => {
    for (const type of [0, 4, 255]) {
      const bytes = audioMessage();
      dataView(bytes).setUint8(4, type);
      expect(() => decodeFlacFrame(bytes)).toThrow(/^invalid FLAC frame type$/);
    }
  });

  test("rejects non-zero flags and either reserved byte", () => {
    const flags = audioMessage();
    flags[5] = 1;
    expect(() => decodeFlacFrame(flags)).toThrow(/^invalid FLAC flags$/);

    for (const reserved of [1, 0x8000]) {
      const bytes = audioMessage();
      dataView(bytes).setUint16(6, reserved, true);
      expect(() => decodeFlacFrame(bytes)).toThrow(/^invalid FLAC reserved field$/);
    }
  });

  test("rejects out-of-range sampleIndex values before encoding", () => {
    for (const sampleIndex of [-1n, FLAC_MAX_SAMPLE_INDEX + 1n]) {
      const frame: FlacFrame = {
        type: "audio",
        sampleIndex,
        sampleCount: 1,
        payload: new Uint8Array([1]),
      };
      expect(() => validateFlacFrame(frame)).toThrow(/^invalid FLAC sampleIndex$/);
      expect(() => encodeFlacFrame(frame)).toThrow(/^invalid FLAC sampleIndex$/);
    }
  });

  test("enforces the audio sampleCount range and boundaries", () => {
    for (const sampleCount of [1, FLAC_MAX_BLOCK_SAMPLES]) {
      const frame: FlacFrame = {
        type: "audio",
        sampleIndex: 0n,
        sampleCount,
        payload: new Uint8Array([1]),
      };
      expect(decodeFlacFrame(encodeFlacFrame(frame)).sampleCount).toBe(sampleCount);
    }

    for (const sampleCount of [-1, 0, 1.5, FLAC_MAX_BLOCK_SAMPLES + 1, 0x1_0000_0000]) {
      const frame: FlacFrame = {
        type: "audio",
        sampleIndex: 0n,
        sampleCount,
        payload: new Uint8Array([1]),
      };
      expect(() => encodeFlacFrame(frame)).toThrow();
    }

    for (const sampleCount of [0, FLAC_MAX_BLOCK_SAMPLES + 1, 0xffff_ffff]) {
      const bytes = audioMessage();
      dataView(bytes).setUint32(16, sampleCount, true);
      expect(() => decodeFlacFrame(bytes)).toThrow(/^invalid FLAC audio frame$/);
    }
  });

  test("enforces init and end invariants during encoding", () => {
    const invalidFrames: FlacFrame[] = [
      {
        type: "init",
        sampleIndex: 1n,
        sampleCount: 0,
        payload: new Uint8Array([1]),
      },
      {
        type: "init",
        sampleIndex: 0n,
        sampleCount: 1,
        payload: new Uint8Array([1]),
      },
      {
        type: "init",
        sampleIndex: 0n,
        sampleCount: 0,
        payload: new Uint8Array(),
      },
      {
        type: "audio",
        sampleIndex: 0n,
        sampleCount: 1,
        payload: new Uint8Array(),
      },
      {
        type: "end",
        sampleIndex: 0n,
        sampleCount: 1,
        payload: new Uint8Array(),
      },
      {
        type: "end",
        sampleIndex: 0n,
        sampleCount: 0,
        payload: new Uint8Array([1]),
      },
    ];

    for (const frame of invalidFrames) {
      expect(() => validateFlacFrame(frame)).toThrow();
      expect(() => encodeFlacFrame(frame)).toThrow();
    }
  });

  test("enforces per-type invariants after decoding", () => {
    const initIndex = encodeFlacFrame({
      type: "init",
      sampleIndex: 0n,
      sampleCount: 0,
      payload: new Uint8Array([1]),
    });
    dataView(initIndex).setBigUint64(8, 1n, true);
    expect(() => decodeFlacFrame(initIndex)).toThrow(/^invalid FLAC init frame$/);

    const initCount = encodeFlacFrame({
      type: "init",
      sampleIndex: 0n,
      sampleCount: 0,
      payload: new Uint8Array([1]),
    });
    dataView(initCount).setUint32(16, 1, true);
    expect(() => decodeFlacFrame(initCount)).toThrow(/^invalid FLAC init frame$/);

    const empty = encodeFlacFrame({
      type: "end",
      sampleIndex: 0n,
      sampleCount: 0,
      payload: new Uint8Array(),
    });
    const emptyInit = empty.slice();
    dataView(emptyInit).setUint8(4, FLAC_TYPE_INIT);
    expect(() => decodeFlacFrame(emptyInit)).toThrow(/^invalid FLAC init frame$/);

    const emptyAudio = empty.slice();
    dataView(emptyAudio).setUint8(4, FLAC_TYPE_AUDIO);
    dataView(emptyAudio).setUint32(16, 1, true);
    expect(() => decodeFlacFrame(emptyAudio)).toThrow(/^invalid FLAC audio frame$/);

    const endCount = empty.slice();
    dataView(endCount).setUint32(16, 1, true);
    expect(() => decodeFlacFrame(endCount)).toThrow(/^invalid FLAC end frame$/);

    const endPayload = audioMessage();
    dataView(endPayload).setUint8(4, FLAC_TYPE_END);
    dataView(endPayload).setUint32(16, 0, true);
    expect(() => decodeFlacFrame(endPayload)).toThrow(/^invalid FLAC end frame$/);
  });

  test("uses one shared block size for PCM and FLAC", () => {
    expect(FLAC_BLOCK_SAMPLES).toBe(4_096);
    expect(FLAC_MAX_BLOCK_SAMPLES).toBe(FLAC_BLOCK_SAMPLES);
  });

  test("accepts exactly 65536 bytes and rejects larger messages", () => {
    expect(FLAC_MAX_MESSAGE_BYTES).toBe(65_536);
    expect(FLAC_MAX_PAYLOAD_BYTES).toBe(65_512);

    const maximum: FlacFrame = {
      type: "audio",
      sampleIndex: 0n,
      sampleCount: 1,
      payload: new Uint8Array(FLAC_MAX_PAYLOAD_BYTES).fill(0x5a),
    };
    const encoded = encodeFlacFrame(maximum);
    expect(encoded.byteLength).toBe(FLAC_MAX_MESSAGE_BYTES);
    const decoded = decodeFlacFrame(encoded);
    expect(decoded.payload.byteLength).toBe(FLAC_MAX_PAYLOAD_BYTES);
    expect(decoded.payload[decoded.payload.length - 1]).toBe(0x5a);

    const oversized: FlacFrame = {
      type: "init",
      sampleIndex: 0n,
      sampleCount: 0,
      payload: new Uint8Array(FLAC_MAX_PAYLOAD_BYTES + 1),
    };
    expect(() => validateFlacFrame(oversized)).toThrow(/^FLAC message too large$/);
    expect(() => encodeFlacFrame(oversized)).toThrow(/^FLAC message too large$/);
    expect(() => decodeFlacFrame(new Uint8Array(FLAC_MAX_MESSAGE_BYTES + 1))).toThrow(
      /^FLAC message too large$/,
    );
  });
});
