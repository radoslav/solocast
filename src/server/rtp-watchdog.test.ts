import { describe, expect, test } from "vitest";
import {
  createRtpWatchdog,
  ICE_DISCONNECTED_GRACE_MS,
  RTP_IDLE_TIMEOUT_MS,
  RTP_INITIAL_TIMEOUT_MS,
  type RtpWatchdogError,
} from "./rtp-watchdog.ts";

function setup() {
  const errors: RtpWatchdogError[] = [];
  const watchdog = createRtpWatchdog({ onError: (err) => errors.push(err) });
  return { errors, watchdog };
}

function codes(errors: RtpWatchdogError[]): string[] {
  return errors.map((error) => error.code);
}

describe("RTP watchdog", () => {
  test("uses the required timeouts", () => {
    expect(RTP_INITIAL_TIMEOUT_MS).toBe(3_000);
    expect(RTP_IDLE_TIMEOUT_MS).toBe(2_000);
    expect(ICE_DISCONNECTED_GRACE_MS).toBe(5_000);
  });

  test("ignores pre-active events and starts a fresh initial window", () => {
    const { errors, watchdog } = setup();

    watchdog.onRtp(0);
    watchdog.onIceState("failed", 0);
    watchdog.tick(10_000);
    expect(errors).toEqual([]);

    watchdog.start(10_000);
    watchdog.tick(12_999);
    expect(errors).toEqual([]);
    watchdog.tick(13_000);
    expect(codes(errors)).toEqual(["rtp_timeout"]);
  });

  test("reports an initial timeout only once until restart", () => {
    const { errors, watchdog } = setup();
    watchdog.start(0);

    watchdog.tick(2_999);
    expect(errors).toEqual([]);
    watchdog.tick(3_000);
    watchdog.tick(10_000);
    watchdog.onRtp(10_000);
    watchdog.onIceState("failed", 10_000);
    watchdog.onIceState("closed", 10_000);
    expect(codes(errors)).toEqual(["rtp_timeout"]);
    expect(errors[0]).toBeInstanceOf(Error);

    watchdog.start(20_000);
    watchdog.onIceState("failed", 20_000);
    watchdog.onIceState("closed", 20_001);
    watchdog.tick(30_000);
    expect(codes(errors)).toEqual(["rtp_timeout", "ice_failed"]);
  });

  test("valid RTP replaces the initial window and resets the idle window", () => {
    const { errors, watchdog } = setup();
    watchdog.start(0);
    watchdog.onRtp(1_000);

    watchdog.tick(3_000);
    expect(errors).toEqual([]);
    watchdog.onRtp(3_000);
    watchdog.tick(5_000);
    expect(errors).toEqual([]);
    watchdog.tick(5_001);
    expect(codes(errors)).toEqual(["rtp_timeout"]);
  });

  test("honors a configured idle timeout and exposes the RTP age", () => {
    const errors: RtpWatchdogError[] = [];
    const watchdog = createRtpWatchdog({ idleTimeoutMs: 10_000, onError: (err) => errors.push(err) });
    watchdog.start(0);
    watchdog.onRtp(1_000);

    expect(watchdog.rtpIdleMs(4_000)).toBe(3_000);
    watchdog.onRtp(5_000);
    watchdog.tick(15_000);
    expect(errors).toEqual([]);
    watchdog.tick(15_001);
    expect(codes(errors)).toEqual(["rtp_timeout"]);
    expect(watchdog.rtpIdleMs(15_001)).toBe(10_001);
  });

  test("disconnected suppresses the initial timeout until its grace expires", () => {
    const { errors, watchdog } = setup();
    watchdog.start(0);
    watchdog.onIceState("disconnected", 1_000);

    watchdog.tick(3_000);
    watchdog.tick(5_999);
    expect(errors).toEqual([]);
    watchdog.tick(6_000);
    expect(codes(errors)).toEqual(["ice_disconnected"]);
  });

  test("disconnected suppresses ordinary idle timeout during grace", () => {
    const { errors, watchdog } = setup();
    watchdog.start(0);
    watchdog.onRtp(1_000);
    watchdog.onIceState("disconnected", 1_500);

    watchdog.tick(3_500);
    watchdog.tick(6_499);
    expect(errors).toEqual([]);
    watchdog.tick(6_500);
    expect(codes(errors)).toEqual(["ice_disconnected"]);
  });

  test("RTP flowing throughout disconnected prevents failure after grace", () => {
    const { errors, watchdog } = setup();
    watchdog.start(0);
    watchdog.onRtp(500);
    watchdog.onIceState("disconnected", 1_000);

    for (let atMs = 1_500; atMs <= 10_000; atMs += 500) {
      watchdog.onRtp(atMs);
      watchdog.tick(atMs);
    }
    expect(errors).toEqual([]);
  });

  test("stopping RTP after disconnected grace reports ice_disconnected", () => {
    const { errors, watchdog } = setup();
    watchdog.start(0);
    watchdog.onIceState("disconnected", 0);
    watchdog.onRtp(4_900);

    watchdog.tick(5_000);
    watchdog.tick(6_900);
    expect(errors).toEqual([]);
    watchdog.tick(6_901);
    expect(codes(errors)).toEqual(["ice_disconnected"]);
  });

  test("repeated disconnected notifications do not extend grace", () => {
    const { errors, watchdog } = setup();
    watchdog.start(0);
    watchdog.onIceState("disconnected", 0);
    watchdog.onIceState("disconnected", 4_000);

    watchdog.tick(4_999);
    expect(errors).toEqual([]);
    watchdog.tick(5_000);
    expect(codes(errors)).toEqual(["ice_disconnected"]);
  });

  test("ICE recovery clears disconnected grace", () => {
    const { errors, watchdog } = setup();
    watchdog.start(0);
    watchdog.onIceState("disconnected", 0);
    watchdog.onIceState("connected", 1_000);

    watchdog.tick(2_999);
    expect(errors).toEqual([]);
    watchdog.tick(3_000);
    expect(codes(errors)).toEqual(["rtp_timeout"]);
  });

  for (const state of ["failed", "closed"] as const) {
    test(`${state} reports ice_failed immediately`, () => {
      const { errors, watchdog } = setup();
      watchdog.start(100);

      watchdog.onIceState(state, 101);
      expect(codes(errors)).toEqual(["ice_failed"]);
      watchdog.tick(10_000);
      expect(codes(errors)).toEqual(["ice_failed"]);
    });
  }

  test("start resets prior RTP and ICE state", () => {
    const { errors, watchdog } = setup();
    watchdog.start(0);
    watchdog.onRtp(0);
    watchdog.onIceState("disconnected", 0);

    watchdog.start(10_000);
    watchdog.tick(12_999);
    expect(errors).toEqual([]);
    watchdog.tick(13_000);
    expect(codes(errors)).toEqual(["rtp_timeout"]);
  });

  test("stop disables events before and after failures and allows restart", () => {
    const { errors, watchdog } = setup();
    watchdog.start(0);
    watchdog.stop();

    watchdog.onRtp(1_000);
    watchdog.onIceState("failed", 1_000);
    watchdog.tick(10_000);
    expect(errors).toEqual([]);

    watchdog.start(10_000);
    watchdog.tick(13_000);
    expect(codes(errors)).toEqual(["rtp_timeout"]);
    watchdog.stop();
    watchdog.onIceState("closed", 13_001);
    watchdog.tick(20_000);
    expect(codes(errors)).toEqual(["rtp_timeout"]);

    watchdog.start(30_000);
    watchdog.tick(32_999);
    expect(codes(errors)).toEqual(["rtp_timeout"]);
    watchdog.onIceState("failed", 33_000);
    expect(codes(errors)).toEqual(["rtp_timeout", "ice_failed"]);
  });
});
