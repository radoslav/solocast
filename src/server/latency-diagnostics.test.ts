import { describe, expect, test } from "vitest";
import { LatencyTelemetry } from "../shared/latency.ts";
import { LatencyDiagnostics } from "./latency-diagnostics.ts";

function harness(options: { capacity?: number; pollMs?: number; reportMs?: number } = {}) {
  const telemetry = new LatencyTelemetry({ enabled: true, capacity: options.capacity ?? 4_096, now: () => 0 });
  const logs: string[] = [];
  const diagnostics = new LatencyDiagnostics({
    profile: "20-240",
    log: (line) => logs.push(line),
    telemetry,
    pollMs: options.pollMs,
    reportMs: options.reportMs,
  });
  return { telemetry, diagnostics, logs };
}

describe("LatencyDiagnostics", () => {
  test("polls without duplication and reports all counters after five seconds", () => {
    const { telemetry, diagnostics, logs } = harness();
    telemetry.mark("rtp.receive", { seq: 999 });
    diagnostics.start(1_000);
    telemetry.mark("rtp.receive");
    telemetry.mark("rtp.gap", { value: 2 });
    telemetry.mark("rtp.gap", { value: 1 });
    telemetry.mark("reorder.release", { detail: "media" });
    telemetry.mark("reorder.release", { detail: "loss" });
    telemetry.mark("reorder.release", { detail: "resync:timestamp-discontinuity" });
    telemetry.mark("playback.write", { queueMs: 60, rate: 1.001 });
    telemetry.mark("playback.drain", { value: 2, queueMs: 70, rate: 1.002 });
    telemetry.mark("rebuffer", { queueMs: 0 });
    telemetry.mark("drop", { value: 20, queueMs: 80 });
    telemetry.mark("resync", { queueMs: 80, rate: 1 });
    telemetry.mark("decode.plc");
    telemetry.mark("decode.fec");
    telemetry.mark("nack.request", { value: 2 });
    telemetry.mark("nack.recovery");

    diagnostics.tick(1_049);
    diagnostics.tick(1_100);
    expect(logs).toEqual([]);
    telemetry.mark("playback.write", { queueMs: 85, rate: 1.003 });
    telemetry.mark("playback.drain", { value: 6, queueMs: 90, rate: 1.004 });
    diagnostics.tick(1_150);
    diagnostics.tick(6_000, 12.5);

    expect(logs).toEqual([
      "latency opus 20-240 window=5000ms rtp=1 rtpIdleMs=12.5 gapSeq=3 writes=2 rebuffer=1 drop=1 dropMs=20 resync=1 reorderResync=1 reorderResyncLast=timestamp-discontinuity lossEmitted=1 plc=1 fec=1 nackReq=1 nackSeq=2 nackRec=1 qLastMs=90.0 qMaxMs=90.0 drainAvgMs=4.00 drainMaxMs=6.00 rateLast=1.00400 rateMin=1.00100 rateMax=1.00400",
    ]);
    diagnostics.tick(6_000);
    expect(logs).toHaveLength(1);
    diagnostics.close(6_001);
    expect(logs[1]).toContain("gapSeq=0");
    expect(logs[1]).toContain("reorderResync=0 reorderResyncLast=n/a lossEmitted=0");
    expect(logs[1]).toContain("nackReq=0 nackSeq=0");
  });

  test("reports negotiated recovery features without opening a report window", () => {
    const { diagnostics, logs } = harness();

    diagnostics.negotiation({ nackNegotiated: false, offerFec: true, answerFec: true });
    diagnostics.close(1_000);

    expect(logs).toEqual([
      "latency opus 20-240 negotiation nackNegotiated=0 offerFec=1 answerFec=1",
    ]);
  });

  test("reports empty active windows with n/a metrics and closes idempotently", () => {
    const { diagnostics, logs } = harness();
    diagnostics.tick(1_000);
    diagnostics.start(2_000);
    diagnostics.tick(6_999);
    expect(logs).toEqual([]);

    diagnostics.tick(7_000);
    expect(logs).toEqual([
      "latency opus 20-240 window=5000ms rtp=0 rtpIdleMs=n/a gapSeq=0 writes=0 rebuffer=0 drop=0 dropMs=0 resync=0 reorderResync=0 reorderResyncLast=n/a lossEmitted=0 plc=0 fec=0 nackReq=0 nackSeq=0 nackRec=0 qLastMs=n/a qMaxMs=n/a drainAvgMs=n/a drainMaxMs=n/a rateLast=n/a rateMin=n/a rateMax=n/a",
    ]);

    diagnostics.close(7_010);
    diagnostics.close(7_020);
    diagnostics.tick(12_000);
    diagnostics.start(13_000);
    expect(logs).toHaveLength(2);
    expect(logs[1]).toBe(
      "latency opus 20-240 final=true window=10ms rtp=0 rtpIdleMs=n/a gapSeq=0 writes=0 rebuffer=0 drop=0 dropMs=0 resync=0 reorderResync=0 reorderResyncLast=n/a lossEmitted=0 plc=0 fec=0 nackReq=0 nackSeq=0 nackRec=0 qLastMs=n/a qMaxMs=n/a drainAvgMs=n/a drainMaxMs=n/a rateLast=n/a rateMin=n/a rateMax=n/a",
    );
  });

  test("close drains pending events before the final report", () => {
    const { telemetry, diagnostics, logs } = harness();
    telemetry.mark("rebuffer");
    diagnostics.tick(1_000);
    diagnostics.start(2_000);
    telemetry.mark("rebuffer", { queueMs: 0 });
    telemetry.mark("drop", { value: 20.5, queueMs: 80 });

    diagnostics.close(2_050);

    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("final=true window=50ms");
    expect(logs[0]).toContain("rebuffer=1 drop=1 dropMs=20.5");
    expect(logs[0]).toContain("qLastMs=80.0 qMaxMs=80.0");
  });

  test("surfaces telemetry events lost between polls", () => {
    const { telemetry, diagnostics, logs } = harness({ capacity: 2 });
    diagnostics.start(0);
    telemetry.mark("rebuffer");
    telemetry.mark("rebuffer");
    telemetry.mark("rebuffer");

    diagnostics.close(100);

    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("rebuffer=2");
    expect(logs[0]).toContain("telemetryLost=1");
  });

  test("reports the final RTP age at session close", () => {
    const { diagnostics, logs } = harness();
    diagnostics.start(0);
    diagnostics.tick(1_000, 25);
    diagnostics.close(1_500, 2_000.5);

    expect(logs[0]).toContain("final=true");
    expect(logs[0]).toContain("rtpIdleMs=2000.5");
  });

  test("rejects invalid polling and reporting intervals", () => {
    const telemetry = new LatencyTelemetry({ enabled: true });
    for (const options of [{ pollMs: 0 }, { reportMs: Number.NaN }, { reportMs: -1 }]) {
      expect(() => new LatencyDiagnostics({ profile: "20-280", log: () => {}, telemetry, ...options })).toThrow(RangeError);
    }
  });
});
