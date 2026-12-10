import { describe, expect, test } from "vitest";
import {
  GenericNack,
  RtcpTransportLayerFeedback,
  type RTCRtpReceiver,
} from "werift";
import { NackManager, type MissingSequences } from "./audio-nack.ts";

const SSRC = 0x12345678;
const RTCP_SSRC = 0x07654321;

type FakeOptions = {
  enabled?: boolean;
  delayMs?: number;
  retryMs?: number;
  marginMs?: number;
  frameMs?: number;
  rttMs?: number;
  onWarning?: (error: Error) => void;
  sendRtcp?: (packets: RtcpTransportLayerFeedback[]) => number | undefined | Promise<number | undefined>;
};

function fakeManager(options: FakeOptions = {}) {
  const nacks: GenericNack[] = [];
  const sends: RtcpTransportLayerFeedback[][] = [];
  const receiver = {
    rtcpSsrc: RTCP_SSRC,
    transport: {
      sendRtcp(packets: RtcpTransportLayerFeedback[]) {
        sends.push(packets);
        return options.sendRtcp?.(packets) ?? 1;
      },
    },
  } as unknown as RTCRtpReceiver;
  const manager = new NackManager(receiver, {
    enabled: options.enabled ?? true,
    delayMs: options.delayMs,
    retryMs: options.retryMs,
    marginMs: options.marginMs,
    frameMs: options.frameMs,
    onWarning: options.onWarning,
    createFeedback(nack) {
      nacks.push(nack);
      return new RtcpTransportLayerFeedback({ feedback: nack });
    },
  });
  const evaluate = manager.evaluate.bind(manager);
  manager.evaluate = function (missing, ssrc, now, playoutDeadline, estimatedRttMs) {
    return evaluate(
      missing,
      ssrc,
      now,
      arguments.length >= 4 ? playoutDeadline : now + 10_000,
      arguments.length >= 5 ? estimatedRttMs : (options.rttMs ?? 1),
    );
  };
  return {
    manager,
    nacks,
    sends,
    lost: () => nacks.map((nack) => [...nack.lost]),
  };
}

function missing(nextSeq: number, oldestSeq: number): MissingSequences {
  return { nextSeq, oldestSeq };
}

async function flushWarnings(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

describe("NackManager", () => {
  test("does nothing when NACK is disabled", () => {
    const { manager, sends, nacks } = fakeManager({ enabled: false });

    manager.evaluate(missing(100, 103), SSRC, 0);
    manager.evaluate(missing(100, 103), SSRC, 1_000);
    manager.resolve(100);
    manager.markLoss(101);

    expect(sends).toEqual([]);
    expect(nacks).toEqual([]);
  });

  test("requires both an RTT estimate and a playout deadline", () => {
    const { manager, sends } = fakeManager({ delayMs: 0 });
    const gap = missing(100, 101);

    manager.evaluate(gap, SSRC, 0, undefined, 1);
    manager.evaluate(gap, SSRC, 0, 1_000, undefined);
    expect(sends).toEqual([]);
  });

  test("sends the first NACK after 20 ms when the dynamic gate passes", () => {
    const { manager, nacks, sends, lost } = fakeManager();

    manager.evaluate(missing(100, 103), SSRC, 0);
    manager.evaluate(missing(100, 103), SSRC, 19);
    expect(sends).toEqual([]);

    manager.evaluate(missing(100, 103), SSRC, 20);
    expect(lost()).toEqual([[100, 101, 102]]);
    expect(nacks[0]?.mediaSourceSsrc).toBe(SSRC);
    expect(nacks[0]?.senderSsrc).toBe(RTCP_SSRC);
    expect(sends[0]?.[0]?.feedback).toBe(nacks[0]);
  });

  test("uses the configured delay, retry and margin", () => {
    const { manager, lost } = fakeManager({ delayMs: 5, retryMs: 20, marginMs: 20 });
    const gap = missing(100, 101);

    manager.evaluate(gap, SSRC, 0, 100);
    manager.evaluate(gap, SSRC, 4, 100);
    expect(lost()).toEqual([]);

    manager.evaluate(gap, SSRC, 5, 100);
    manager.evaluate(gap, SSRC, 24, 100);
    expect(lost()).toEqual([[100]]);

    manager.evaluate(gap, SSRC, 25, 100);
    manager.evaluate(gap, SSRC, 45, 100);
    expect(lost()).toEqual([[100], [100], [100]]);
  });

  test("distinguishes original delivery from recovery after a NACK request", () => {
    const original = fakeManager();
    original.manager.evaluate(missing(100, 101), SSRC, 0);
    expect(original.manager.resolve(100)).toBe(false);

    const recovered = fakeManager();
    recovered.manager.evaluate(missing(100, 101), SSRC, 0);
    recovered.manager.evaluate(missing(100, 101), SSRC, 20);
    expect(recovered.manager.resolve(100)).toBe(true);
  });

  test("deduplicates an unchanged missing range", () => {
    const { manager, lost } = fakeManager();
    const gap = missing(100, 102);

    manager.evaluate(gap, SSRC, 0);
    manager.evaluate(gap, SSRC, 10);
    manager.evaluate(gap, SSRC, 20);
    manager.evaluate(gap, SSRC, 20);
    manager.evaluate(gap, SSRC, 44);
    expect(lost()).toEqual([[100, 101]]);

    manager.evaluate(gap, SSRC, 45);
    expect(lost()).toEqual([[100, 101], [100, 101]]);
  });

  test("retries every 25 ms and stops after four attempts per sequence", () => {
    const { manager, lost } = fakeManager();
    const gap = missing(100, 102);
    manager.evaluate(gap, SSRC, 0);

    for (const now of [20, 45, 70, 95, 120, 1_000]) {
      manager.evaluate(gap, SSRC, now);
    }

    expect(lost()).toEqual([
      [100, 101],
      [100, 101],
      [100, 101],
      [100, 101],
    ]);
  });

  test("tracks recovery after the final retry but not after emitted loss", () => {
    const { manager } = fakeManager();
    const gap = missing(100, 102);
    manager.evaluate(gap, SSRC, 0);
    for (const now of [20, 45, 70, 95]) {
      manager.evaluate(gap, SSRC, now);
    }

    expect(manager.resolve(100)).toBe(true);
    manager.markLoss(101);
    expect(manager.resolve(101)).toBe(false);
  });

  test("blocks NACK when RTT plus margin cannot meet the playout deadline", () => {
    const { manager, sends } = fakeManager();
    const gap = missing(100, 101);

    manager.evaluate(gap, SSRC, 0, 45);
    manager.evaluate(gap, SSRC, 20, 45);
    manager.evaluate(gap, SSRC, 44, 45);
    manager.evaluate(gap, SSRC, 45, 45);
    manager.evaluate(gap, SSRC, 46, 45);
    expect(sends).toEqual([]);

    const equality = fakeManager();
    equality.manager.evaluate(missing(100, 101), SSRC, 0, 61);
    equality.manager.evaluate(missing(100, 101), SSRC, 20, 61);
    expect(equality.lost()).toEqual([]);

    const boundary = fakeManager();
    boundary.manager.evaluate(missing(100, 102), SSRC, 0, 62);
    boundary.manager.evaluate(missing(100, 102), SSRC, 20, 62);
    expect(boundary.lost()).toEqual([[100, 101]]);
  });

  test("applies the playout deadline separately to each packet in a gap", () => {
    const { manager, lost } = fakeManager();
    const gap = missing(100, 103);

    manager.evaluate(gap, SSRC, 0, 120);
    manager.evaluate(gap, SSRC, 101, 120);

    expect(lost()).toEqual([[102]]);
  });

  test("batches at most 32 sequence numbers per RTCP report", () => {
    const { manager, sends, lost } = fakeManager();
    const expected = Array.from({ length: 40 }, (_, index) => 1_000 + index);

    manager.evaluate(missing(1_000, 1_040), SSRC, 0);
    manager.evaluate(missing(1_000, 1_040), SSRC, 20);

    expect(lost().map((batch) => batch.length)).toEqual([32, 8]);
    expect(lost().flat()).toEqual(expected);
    expect(sends.map((batch) => batch.length)).toEqual([1, 1]);
  });

  test("handles sequence wrap without numeric sorting", () => {
    const { manager, lost } = fakeManager();
    const gap = missing(65_534, 2);
    manager.evaluate(gap, SSRC, 0);
    manager.evaluate(gap, SSRC, 20);
    expect(lost()).toEqual([[65_534, 65_535, 0, 1]]);

    manager.resolve(0);
    manager.evaluate(gap, SSRC, 45);
    expect(lost()).toEqual([
      [65_534, 65_535, 0, 1],
      [65_534, 65_535, 1],
    ]);
  });

  test("resets attempts and emitted-loss state when the SSRC changes", () => {
    const { manager, nacks, lost } = fakeManager();
    const gap = missing(100, 102);
    manager.evaluate(gap, SSRC, 0);
    manager.evaluate(gap, SSRC, 20);
    manager.markLoss(100);

    const nextSsrc = SSRC + 1;
    manager.evaluate(gap, nextSsrc, 45);
    manager.evaluate(gap, nextSsrc, 64);
    expect(lost()).toEqual([[100, 101]]);

    manager.evaluate(gap, nextSsrc, 65);
    expect(lost()).toEqual([[100, 101], [100, 101]]);
    expect(nacks[1]?.mediaSourceSsrc).toBe(nextSsrc);
  });

  test("removes recovered sequences without resetting other retry schedules", () => {
    const { manager, lost } = fakeManager();
    const gap = missing(100, 103);
    manager.evaluate(gap, SSRC, 0);
    manager.resolve(101);

    manager.evaluate(gap, SSRC, 20);
    manager.evaluate(gap, SSRC, 45);
    expect(lost()).toEqual([[100, 102], [100, 102]]);

    manager.resolve(100);
    manager.resolve(102);
    manager.evaluate(gap, SSRC, 70);
    manager.evaluate(gap, SSRC, 1_000);
    expect(lost()).toHaveLength(2);
  });

  test("prunes sequences that are no longer in the missing range", () => {
    const { manager, lost } = fakeManager();
    manager.evaluate(missing(100, 104), SSRC, 0);
    manager.evaluate(missing(100, 104), SSRC, 20);

    manager.evaluate(missing(102, 104), SSRC, 45);
    expect(lost()).toEqual([[100, 101, 102, 103], [102, 103]]);
  });

  test("never sends a sequence after its loss is emitted", () => {
    const { manager, lost } = fakeManager();
    const gap = missing(100, 103);
    manager.markLoss(101);
    manager.evaluate(gap, SSRC, 0);
    manager.evaluate(gap, SSRC, 20);
    expect(lost()).toEqual([[100, 102]]);

    manager.markLoss(100);
    manager.evaluate(gap, SSRC, 45);
    expect(lost()).toEqual([[100, 102], [102]]);

    manager.markLoss(102);
    manager.evaluate(gap, SSRC, 70);
    manager.evaluate(gap, SSRC, 1_000);
    expect(lost()).toHaveLength(2);
  });

  test("reset restarts the initial delay and close is permanent", () => {
    const resettable = fakeManager();
    const gap = missing(100, 102);
    resettable.manager.evaluate(gap, SSRC, 0);
    resettable.manager.evaluate(gap, SSRC, 20);
    resettable.manager.reset();
    resettable.manager.evaluate(gap, SSRC, 45);
    resettable.manager.evaluate(gap, SSRC, 64);
    expect(resettable.lost()).toEqual([[100, 101]]);
    resettable.manager.evaluate(gap, SSRC, 65);
    expect(resettable.lost()).toEqual([[100, 101], [100, 101]]);

    const closed = fakeManager();
    closed.manager.evaluate(gap, SSRC, 0);
    closed.manager.evaluate(gap, SSRC, 20);
    closed.manager.close();
    closed.manager.evaluate(gap, SSRC, 45);
    closed.manager.reset();
    closed.manager.evaluate(gap, SSRC, 1_000);
    closed.manager.close();
    expect(closed.lost()).toEqual([[100, 101]]);
  });

  test("rejected sendRtcp promises only produce warnings and retries remain bounded", async () => {
    const failure = new Error("RTCP unavailable");
    const warnings: Error[] = [];
    const { manager, lost } = fakeManager({
      onWarning: (error) => warnings.push(error),
      sendRtcp: () => Promise.reject(failure),
    });
    const gap = missing(100, 102);
    manager.evaluate(gap, SSRC, 0);

    expect(() => manager.evaluate(gap, SSRC, 20)).not.toThrow();
    await flushWarnings();
    expect(warnings).toEqual([failure]);

    manager.evaluate(gap, SSRC, 45);
    await flushWarnings();
    expect(warnings).toEqual([failure, failure]);
    expect(lost()).toEqual([[100, 101], [100, 101]]);
  });

  test("sendRtcp rejection is swallowed when no warning hook is provided", async () => {
    const { manager, lost } = fakeManager({
      sendRtcp: () => Promise.reject(new Error("ignored")),
    });
    const gap = missing(100, 102);
    manager.evaluate(gap, SSRC, 0);
    manager.evaluate(gap, SSRC, 20);
    await flushWarnings();

    expect(lost()).toEqual([[100, 101]]);
  });

  test("synchronous sendRtcp errors are warnings too", () => {
    const failure = new Error("closed transport");
    const warnings: Error[] = [];
    const { manager } = fakeManager({
      onWarning: (error) => warnings.push(error),
      sendRtcp: () => {
        throw failure;
      },
    });
    const gap = missing(100, 102);
    manager.evaluate(gap, SSRC, 0);

    expect(() => manager.evaluate(gap, SSRC, 20)).not.toThrow();
    expect(warnings).toEqual([failure]);
  });
});
