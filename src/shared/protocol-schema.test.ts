import Ajv2020, { type ValidateFunction } from "ajv/dist/2020.js";
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";

const schema = JSON.parse(readFileSync(new URL("../../protocol.schema.json", import.meta.url), "utf8")) as Record<string, unknown>;
const protocolText = readFileSync(new URL("../../protocol.md", import.meta.url), "utf8");

const ajv = new Ajv2020({ strict: true, allErrors: true });
const validateMessage = ajv.compile({ ...schema, $ref: "#/$defs/Message" });
const validateClient = ajv.compile({ ...schema, $ref: "#/$defs/ClientMessage" });
const validateServer = ajv.compile({ ...schema, $ref: "#/$defs/ServerMessage" });
const validatePcm = ajv.compile({ ...schema, $ref: "#/$defs/PcmFormat" });

const sessionId = "00000000-0000-4000-8000-000000000001";
const offerId = "10000000-0000-4000-8000-000000000002";
const clientTypes = new Set(["hello", "offer", "eos", "volume"]);
const serverTypes = new Set(["ready", "answer", "active", "replaced", "finished", "error", "volume", "snapshot", "line"]);

function protocolJsonValues(): unknown[] {
  const values: unknown[] = [];
  for (const match of protocolText.matchAll(/```json\n([\s\S]*?)```/g)) {
    const block = (match[1] ?? "").trim();
    try {
      values.push(JSON.parse(block));
    } catch {
      for (const line of block.split("\n")) {
        if (line.trim()) {
          values.push(JSON.parse(line));
        }
      }
    }
  }
  return values;
}

function expectValid(validate: ValidateFunction, value: unknown): void {
  expect(validate(value), ajv.errorsText(validate.errors)).toBe(true);
}

function expectInvalid(validate: ValidateFunction, value: unknown): void {
  expect(validate(value)).toBe(false);
}

describe("protocol JSON schema", () => {
  test("validates every JSON example in protocol.md", () => {
    const values = protocolJsonValues();
    expect(values.length).toBeGreaterThan(0);
    for (const value of values) {
      const type = isRecord(value) && typeof value.type === "string" ? value.type : undefined;
      if (type === undefined) {
        expectValid(validatePcm, value);
        continue;
      }
      expectValid(validateMessage, value);
      if (clientTypes.has(type) && (type !== "volume" || (isRecord(value) && typeof value.seq === "number"))) {
        expectValid(validateClient, value);
      }
      if (serverTypes.has(type) && (type !== "volume" || (isRecord(value) && typeof value.revision === "number"))) {
        expectValid(validateServer, value);
      }
    }
  });

  test("accepts valid conditional and unknown-field shapes", () => {
    expectValid(validateClient, {
      v: 1,
      type: "hello",
      capabilities: { codecs: ["flac"] },
    });
    expectValid(validateServer, {
      v: 1,
      type: "ready",
      capabilities: { codecs: ["flac"], opus: { profile: "20-280", features: ["nack"] } },
      maxMessageBytes: 65536,
    });
    expectValid(validateClient, {
      v: 1,
      type: "hello",
      capabilities: {
        codecs: ["opus"],
        opus: { frameSizes: [20, 10], features: ["nack", "fec"], futureField: true },
        futureField: true,
      },
      token: "secret",
      futureField: true,
    });
    expectValid(validateClient, { v: 1, type: "volume", level: 40, seq: 1 });
    expectValid(validateServer, { v: 1, type: "volume", level: 40, revision: 1, ack: 1 });
    expectValid(validateServer, { type: "snapshot", lines: [], level: 40, revision: 1 });
  });

  test("rejects shape and semantic violations", () => {
    const hello = {
      v: 1,
      type: "hello",
      capabilities: { codecs: ["opus"], opus: { frameSizes: [20], features: ["fec"] } },
    };
    const ready = {
      v: 1,
      type: "ready",
      capabilities: { codecs: ["opus"], opus: { profile: "20-280", features: ["nack"] } },
      maxMessageBytes: 65536,
    };
    const offer = {
      v: 1,
      type: "offer",
      sessionId,
      offerId,
      codec: "opus",
      format: { sampleRate: 48000, channels: 2, bitsPerSample: 16 },
      opus: { profile: "20-280" },
      sdp: "v=0",
    };
    const answer = {
      v: 1,
      type: "answer",
      sessionId,
      offerId,
      codec: "opus",
      opus: { profile: "20-280" },
      sdp: "v=0",
    };

    expectInvalid(validateServer, { ...ready, maxMessageBytes: 65535 });
    expectInvalid(validateClient, { ...hello, capabilities: { codecs: ["opus"], opus: { features: ["fec"] } } });
    expectInvalid(validateClient, { ...hello, capabilities: { codecs: ["opus"], opus: { frameSizes: [20] } } });
    expectInvalid(validateServer, { ...ready, capabilities: { codecs: ["opus"] } });
    expectInvalid(validateServer, { ...ready, capabilities: { codecs: ["opus"], opus: { profile: "bad", features: [] } } });
    expectInvalid(validateClient, { ...offer, codec: "flac" });
    expectInvalid(validateClient, { ...offer, opus: undefined });
    expectInvalid(validateServer, { ...answer, codec: "flac" });
    expectInvalid(validateServer, { ...answer, opus: undefined });
    expectInvalid(validateServer, { v: 1, type: "replaced", sessionId, offerId, bySessionId: sessionId });
    expectInvalid(validateClient, { v: 1, type: "eos", sessionId, offerId, lastSeq: 1 });
    expectInvalid(validateServer, { v: 1, type: "error", code: "invalid_message", fatal: true, message: "x", sessionId });
    expectInvalid(validateClient, { v: 1, type: "volume", level: 151, seq: 1 });
    expectInvalid(validateClient, { v: 1, type: "volume", level: 40 });
    expectInvalid(validateClient, { v: 1, type: "volume", level: 40, seq: 1, revision: 1 });
    expectInvalid(validateServer, { v: 1, type: "volume", level: 40, revision: 1, seq: 1 });
    expectInvalid(validateServer, { type: "snapshot", lines: [], level: 151 });
    expectInvalid(validateServer, { type: "snapshot", lines: [], level: 40 });
  });
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
