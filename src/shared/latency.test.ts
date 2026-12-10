import { describe, expect, test } from "vitest";
import {
  DEFAULT_LATENCY_EVENT_CAPACITY,
  LATENCY_DETAIL_MAX_LENGTH,
  LATENCY_EVENT_NAMES,
  LatencyTelemetry,
  type LatencyEventFields,
  type LatencyEventName,
} from "./latency.ts";

describe("LatencyTelemetry", () => {
  test("is disabled by default and disabled marks do no work", () => {
    let clockReads = 0;
    const telemetry = new LatencyTelemetry({
      now: () => {
        clockReads += 1;
        return 10;
      },
    });

    expect(telemetry.enabled).toBe(false);
    telemetry.mark("encode", { value: 1, detail: "not retained" });
    expect(clockReads).toBe(0);
    expect(telemetry.snapshot()).toEqual([]);
    expect(telemetry.droppedEventCount).toBe(0);
  });

  test("returns timestamped events oldest to newest", () => {
    let now = 100;
    const telemetry = new LatencyTelemetry({ enabled: true, now: () => now++ });
    telemetry.mark("capture.read", { sampleIndex: 0 });
    telemetry.mark("encode", { sampleIndex: 960 });
    telemetry.mark("rtp.send", { seq: 7 });
    telemetry.mark("rtp.gap", { seq: 8, value: 2 });

    expect(telemetry.snapshot()).toEqual([
      { event: "capture.read", timestamp: 100, sampleIndex: 0 },
      { event: "encode", timestamp: 101, sampleIndex: 960 },
      { event: "rtp.send", timestamp: 102, seq: 7 },
      { event: "rtp.gap", timestamp: 103, seq: 8, value: 2 },
    ]);
  });

  test("overwrites the oldest event deterministically at capacity", () => {
    let now = 0;
    const telemetry = new LatencyTelemetry({ enabled: true, capacity: 3, now: () => now++ });
    for (let value = 0; value < 5; value += 1) {
      telemetry.mark("encode", { value });
    }

    expect(telemetry.snapshot().map((event) => event.value)).toEqual([2, 3, 4]);
    expect(telemetry.snapshot().map((event) => event.timestamp)).toEqual([2, 3, 4]);
    expect(telemetry.droppedEventCount).toBe(2);
  });

  test("uses a fixed default capacity of 256", () => {
    const telemetry = new LatencyTelemetry({ enabled: true, now: () => 0 });
    for (let value = 0; value <= DEFAULT_LATENCY_EVENT_CAPACITY; value += 1) {
      telemetry.mark("enqueue", { value });
    }

    const events = telemetry.snapshot();
    expect(events).toHaveLength(256);
    expect(events[0]?.value).toBe(1);
    expect(events.at(-1)?.value).toBe(256);
    expect(telemetry.droppedEventCount).toBe(1);
  });

  test("clear releases events and resets ring and overflow state", () => {
    const telemetry = new LatencyTelemetry({ enabled: true, capacity: 2, now: () => 1 });
    telemetry.mark("decode");
    telemetry.mark("decode.fec");
    telemetry.mark("decode.plc");
    telemetry.clear();

    expect(telemetry.snapshot()).toEqual([]);
    expect(telemetry.droppedEventCount).toBe(0);
    telemetry.mark("rebuffer", { value: 4 });
    expect(telemetry.snapshot()).toEqual([{ event: "rebuffer", timestamp: 1, value: 4 }]);
  });

  test("copies only bounded fields and omits non-finite numeric metadata", () => {
    const telemetry = new LatencyTelemetry({ enabled: true, capacity: 3, now: () => Number.NaN });
    const detail = "x".repeat(LATENCY_DETAIL_MAX_LENGTH * 2);
    telemetry.mark("playback.write", {
      ssrc: 123,
      seq: 65535,
      sampleIndex: 9600,
      queueMs: 20.5,
      deadline: 500,
      rate: 1.002,
      detail,
      value: -1,
    });
    const invalidFields = {
      ssrc: Number.NaN,
      seq: Number.POSITIVE_INFINITY,
      sampleIndex: Number.NEGATIVE_INFINITY,
      queueMs: Number.NaN,
      deadline: Number.POSITIVE_INFINITY,
      rate: Number.NaN,
      value: Number.NEGATIVE_INFINITY,
      detail: "ok",
      pcm: new Uint8Array(4096),
    } as LatencyEventFields & { pcm: Uint8Array };
    telemetry.mark("playback.drain", invalidFields);
    telemetry.mark(`unbounded.${"x".repeat(1000)}` as LatencyEventName);

    expect(telemetry.snapshot()).toEqual([
      {
        event: "playback.write",
        timestamp: 0,
        ssrc: 123,
        seq: 65535,
        sampleIndex: 9600,
        queueMs: 20.5,
        deadline: 500,
        rate: 1.002,
        detail: "x".repeat(LATENCY_DETAIL_MAX_LENGTH),
        value: -1,
      },
      { event: "playback.drain", timestamp: 0, detail: "ok" },
    ]);
    for (const event of telemetry.snapshot()) {
      for (const value of Object.values(event)) {
        if (typeof value === "number") {
          expect(Number.isFinite(value)).toBe(true);
        }
      }
    }
  });

  test("covers the media path without producing logs", () => {
    expect(LATENCY_EVENT_NAMES).toEqual([
      "capture.read",
      "encode",
      "rtp.send",
      "rtp.receive",
      "rtp.gap",
      "reorder.release",
      "decode",
      "decode.fec",
      "decode.plc",
      "enqueue",
      "playback.write",
      "playback.drain",
      "nack.request",
      "nack.recovery",
      "rebuffer",
      "resync",
      "drop",
    ]);
  });

  test("rejects invalid ring capacities", () => {
    for (const capacity of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => new LatencyTelemetry({ capacity })).toThrow(RangeError);
    }
  });
});
