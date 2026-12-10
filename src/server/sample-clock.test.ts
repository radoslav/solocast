import { describe, expect, test } from "vitest";
import { createRtpSampleClock } from "./sample-clock.ts";

const STEP = 960;

describe("RTP sample clock", () => {
  test("maps the initial timestamp to zero and follows normal 960-sample steps", () => {
    const clock = createRtpSampleClock();

    expect(clock.sample(100_000, STEP)).toEqual({ sampleIndex: 0, discontinuity: false });
    expect(clock.sample(100_000 + STEP, STEP)).toEqual({ sampleIndex: STEP, discontinuity: false });
    expect(clock.sample(100_000 + 2 * STEP, STEP)).toEqual({ sampleIndex: 2 * STEP, discontinuity: false });
  });

  test("unwraps RTP timestamp rollover", () => {
    const clock = createRtpSampleClock();
    const start = 0xffff_fc40;

    expect(clock.sample(start, STEP)).toEqual({ sampleIndex: 0, discontinuity: false });
    expect(clock.sample((start + STEP) >>> 0, STEP)).toEqual({ sampleIndex: STEP, discontinuity: false });
    expect(clock.sample((start + 2 * STEP) >>> 0, STEP)).toEqual({ sampleIndex: 2 * STEP, discontinuity: false });
  });

  for (const [kind, startTimestamp, nextTimestamp] of [
    ["backward", 100_000, 5_000],
    ["large", 0, 0x8000_0000],
  ] as const) {
    test(`${kind} timestamp jumps rebase to a nonnegative index after resync`, () => {
      const clock = createRtpSampleClock();

      expect(clock.sample(startTimestamp, STEP)).toEqual({ sampleIndex: 0, discontinuity: false });
      clock.resync(nextTimestamp);
      expect(clock.sample(nextTimestamp, STEP)).toEqual({ sampleIndex: STEP, discontinuity: true });
      expect(clock.sample((nextTimestamp + STEP) >>> 0, STEP)).toEqual({ sampleIndex: 2 * STEP, discontinuity: false });
    });
  }

  test("reset starts a fresh timeline without mixing an old SSRC", () => {
    const clock = createRtpSampleClock();
    expect(clock.sample(10_000, STEP).sampleIndex).toBe(0);
    clock.resync(20_000);
    clock.reset();
    expect(clock.sample(50_000, STEP)).toEqual({ sampleIndex: 0, discontinuity: false });
  });

  test("long gaps rebase to the last emitted end without negative indexes", () => {
    const clock = createRtpSampleClock();
    const start = 5_000;

    expect(clock.sample(start, STEP).sampleIndex).toBe(0);
    for (let lost = 1; lost <= 10; lost += 1) {
      expect(clock.sample(start + lost * STEP, STEP)).toEqual({ sampleIndex: lost * STEP, discontinuity: false });
    }
    const timestamp = start + 21 * STEP;
    clock.resync(timestamp);
    expect(clock.sample(timestamp, STEP)).toEqual({ sampleIndex: 11 * STEP, discontinuity: true });
  });

  test("resync uses the maximum emitted block end", () => {
    const clock = createRtpSampleClock();

    expect(clock.sample(1_000, STEP).sampleIndex).toBe(0);
    expect(clock.sample(1_000 + STEP, 3 * STEP).sampleIndex).toBe(STEP);
    expect(clock.sample(1_000 + 2 * STEP, STEP).sampleIndex).toBe(2 * STEP);
    clock.resync(9_000);
    expect(clock.sample(9_000, STEP)).toEqual({ sampleIndex: 4 * STEP, discontinuity: true });
  });

  test("multiple resyncs use the latest anchor and preserve the stream end", () => {
    const clock = createRtpSampleClock();

    expect(clock.sample(1_000, STEP).sampleIndex).toBe(0);
    clock.resync(50_000);
    clock.resync(60_000);
    expect(clock.sample(60_000, STEP)).toEqual({ sampleIndex: STEP, discontinuity: true });
    expect(clock.sample(60_000 + STEP, STEP)).toEqual({ sampleIndex: 2 * STEP, discontinuity: false });

    clock.resync(1_000);
    expect(clock.sample(1_000, STEP)).toEqual({ sampleIndex: 3 * STEP, discontinuity: true });
    expect(clock.sample(1_000 + STEP, STEP)).toEqual({ sampleIndex: 4 * STEP, discontinuity: false });
  });
});
