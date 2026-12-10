import { describe, expect, test } from "vitest";
import {
  DEFAULT_LATENCY_PROFILE_NAME,
  LATENCY_PROFILE_NAMES,
  LATENCY_PROFILES,
  opusFrameMs,
  parseLatencyProfileName,
  resolveLatencyProfile,
  type LatencyProfileName,
} from "./latency-profile.ts";

const EXPECTED_PROFILES = {
  "20-320": { frameMs: 20, prebufferMs: 240, maxBufferMs: 440, reorderWindowMs: 80, playbackLatencyMs: 80, rtpIdleTimeoutMs: 30_000, nack: { delayFrames: 2, retryFrames: 3, marginFrames: 2 } },
  "20-280": { frameMs: 20, prebufferMs: 200, maxBufferMs: 400, reorderWindowMs: 80, playbackLatencyMs: 80, rtpIdleTimeoutMs: 30_000, nack: { delayFrames: 2, retryFrames: 3, marginFrames: 2 } },
  "20-240": { frameMs: 20, prebufferMs: 160, maxBufferMs: 360, reorderWindowMs: 60, playbackLatencyMs: 80, rtpIdleTimeoutMs: 30_000, nack: { delayFrames: 2, retryFrames: 3, marginFrames: 1 } },
  "20-200": { frameMs: 20, prebufferMs: 120, maxBufferMs: 320, reorderWindowMs: 40, playbackLatencyMs: 80, rtpIdleTimeoutMs: 30_000, nack: { delayFrames: 2, retryFrames: 1, marginFrames: 1 } },
  "10-160": { frameMs: 10, prebufferMs: 120, maxBufferMs: 220, reorderWindowMs: 40, playbackLatencyMs: 40, rtpIdleTimeoutMs: 30_000, nack: { delayFrames: 1, retryFrames: 3, marginFrames: 2 } },
  "10-140": { frameMs: 10, prebufferMs: 100, maxBufferMs: 200, reorderWindowMs: 40, playbackLatencyMs: 40, rtpIdleTimeoutMs: 30_000, nack: { delayFrames: 1, retryFrames: 3, marginFrames: 2 } },
  "10-120": { frameMs: 10, prebufferMs: 80, maxBufferMs: 180, reorderWindowMs: 30, playbackLatencyMs: 40, rtpIdleTimeoutMs: 30_000, nack: { delayFrames: 1, retryFrames: 2, marginFrames: 2 } },
  "10-100": { frameMs: 10, prebufferMs: 60, maxBufferMs: 160, reorderWindowMs: 20, playbackLatencyMs: 40, rtpIdleTimeoutMs: 30_000, nack: { delayFrames: 1, retryFrames: 1, marginFrames: 1 } },
  "5-70": { frameMs: 5, prebufferMs: 50, maxBufferMs: 150, reorderWindowMs: 20, playbackLatencyMs: 20, rtpIdleTimeoutMs: 10_000, nack: null },
  "5-60": { frameMs: 5, prebufferMs: 40, maxBufferMs: 140, reorderWindowMs: 20, playbackLatencyMs: 20, rtpIdleTimeoutMs: 10_000, nack: null },
  "5-50": { frameMs: 5, prebufferMs: 30, maxBufferMs: 130, reorderWindowMs: 15, playbackLatencyMs: 20, rtpIdleTimeoutMs: 10_000, nack: null },
  "5-40": { frameMs: 5, prebufferMs: 20, maxBufferMs: 120, reorderWindowMs: 10, playbackLatencyMs: 20, rtpIdleTimeoutMs: 10_000, nack: null },
} as const;

describe("opus latency profiles", () => {
  test("contains twelve frozen profiles with exact values and valid invariants", () => {
    expect(Object.keys(LATENCY_PROFILES).sort()).toEqual(Object.keys(EXPECTED_PROFILES).sort());
    expect(Object.isFrozen(LATENCY_PROFILES)).toBe(true);
    for (const name of Object.keys(EXPECTED_PROFILES) as LatencyProfileName[]) {
      const profile = LATENCY_PROFILES[name];
      const expected = EXPECTED_PROFILES[name];
      expect(profile).toMatchObject(expected);
      expect(Object.isFrozen(profile)).toBe(true);
      if (profile.nack) {
        expect(Object.isFrozen(profile.nack)).toBe(true);
      }
      expect(profile.name).toBe(`${profile.frameMs}-${profile.prebufferMs + profile.playbackLatencyMs}`);
      expect(profile.frameSamples).toBe(profile.frameMs * 48);
      expect(profile.fecAllowed).toBe(profile.frameMs !== 5);
      expect(profile.maxBufferMs).toBeGreaterThan(profile.prebufferMs);
      expect(profile.maxBufferMs - profile.prebufferMs).toBe(Math.max(10 * profile.frameMs, 100));
      expect((profile.maxBufferMs - profile.prebufferMs) % profile.frameMs).toBe(0);
      expect(profile.reorderWindowMs).toBeLessThanOrEqual(profile.prebufferMs);
      expect(profile.nackSchedulerMs).toBe(5);
      expect(profile.nack === null).toBe(profile.frameMs === 5);
    }
    expect(LATENCY_PROFILE_NAMES).toHaveLength(12);
  });

  test("leaves a bounded RTT budget for the first and second NACK requests", () => {
    const expectedLimits: Record<Exclude<LatencyProfileName, `5-${number}`>, [number, number]> = {
      "20-320": [135, 75],
      "20-280": [95, 35],
      "20-240": [75, 15],
      "20-200": [35, 15],
      "10-160": [75, 45],
      "10-140": [55, 25],
      "10-120": [35, 15],
      "10-100": [25, 15],
    };
    for (const [name, expected] of Object.entries(expectedLimits)) {
      const profile = LATENCY_PROFILES[name as keyof typeof expectedLimits];
      const nack = profile.nack!;
      const first = profile.prebufferMs - profile.frameMs - nack.delayFrames * profile.frameMs
        - profile.nackSchedulerMs - nack.marginFrames * profile.frameMs;
      const second = first - nack.retryFrames * profile.frameMs;
      expect([first, second]).toEqual(expected);
      expect(first).toBeGreaterThanOrEqual(25);
      expect(second).toBeGreaterThanOrEqual(15);
    }
  });

  test("resolves 20-280 by default and every explicit profile ID", () => {
    expect(DEFAULT_LATENCY_PROFILE_NAME).toBe("20-280");
    expect(resolveLatencyProfile()).toBe(LATENCY_PROFILES["20-280"]);
    for (const name of LATENCY_PROFILE_NAMES) {
      expect(parseLatencyProfileName(name)).toBe(LATENCY_PROFILES[name]);
      expect(opusFrameMs(name)).toBe(LATENCY_PROFILES[name].frameMs);
    }
  });

  test("rejects unknown and malformed names with the new format hint", () => {
    for (const name of ["", "safe", "wifi", "eth", "safe-20", "20", "20-999", "10-70", "20-280 "]) {
      expect(() => parseLatencyProfileName(name)).toThrow(RangeError);
    }
    expect(() => parseLatencyProfileName("safe-20")).toThrow("example 20-280");
  });
});
