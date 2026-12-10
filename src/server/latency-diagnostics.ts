import type { LatencyProfileName } from "../shared/latency-profile.ts";
import { LatencyTelemetry, type LatencyEvent } from "../shared/latency.ts";

const DEFAULT_POLL_MS = 100;
const DEFAULT_REPORT_MS = 5_000;
const DIAGNOSTICS_EVENT_CAPACITY = 4_096;

export interface LatencyDiagnosticsOptions {
  readonly profile: LatencyProfileName;
  readonly log: (line: string) => void;
  readonly telemetry?: LatencyTelemetry;
  readonly pollMs?: number;
  readonly reportMs?: number;
}

interface WindowStats {
  rtp: number;
  gapSeq: number;
  writes: number;
  rebuffer: number;
  drop: number;
  dropMs: number;
  resync: number;
  reorderResync: number;
  reorderResyncLast: string | undefined;
  lossEmitted: number;
  plc: number;
  fec: number;
  nackReq: number;
  nackSeq: number;
  nackRec: number;
  telemetryLost: number;
  qLastMs: number | undefined;
  qMaxMs: number | undefined;
  drainTotalMs: number;
  drainCount: number;
  drainMaxMs: number | undefined;
  rateLast: number | undefined;
  rateMin: number | undefined;
  rateMax: number | undefined;
}

function emptyStats(): WindowStats {
  return {
    rtp: 0,
    gapSeq: 0,
    writes: 0,
    rebuffer: 0,
    drop: 0,
    dropMs: 0,
    resync: 0,
    reorderResync: 0,
    reorderResyncLast: undefined,
    lossEmitted: 0,
    plc: 0,
    fec: 0,
    nackReq: 0,
    nackSeq: 0,
    nackRec: 0,
    telemetryLost: 0,
    qLastMs: undefined,
    qMaxMs: undefined,
    drainTotalMs: 0,
    drainCount: 0,
    drainMaxMs: undefined,
    rateLast: undefined,
    rateMin: undefined,
    rateMax: undefined,
  };
}

function positiveMilliseconds(value: number, name: string): number {
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive finite number`);
  }
  return value;
}

function decimal(value: number | undefined, digits: number): string {
  return value === undefined ? "n/a" : value.toFixed(digits);
}

function compact(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

export class LatencyDiagnostics {
  readonly telemetry: LatencyTelemetry;
  private readonly profile: LatencyProfileName;
  private readonly log: (line: string) => void;
  private readonly pollMs: number;
  private readonly reportMs: number;
  private active = false;
  private closed = false;
  private lastPollAt = 0;
  private windowStartedAt = 0;
  private stats = emptyStats();
  private rtpIdleMs: number | undefined;

  constructor(options: LatencyDiagnosticsOptions) {
    this.profile = options.profile;
    this.log = options.log;
    this.telemetry = options.telemetry ?? new LatencyTelemetry({ enabled: true, capacity: DIAGNOSTICS_EVENT_CAPACITY });
    this.pollMs = positiveMilliseconds(options.pollMs ?? DEFAULT_POLL_MS, "pollMs");
    this.reportMs = positiveMilliseconds(options.reportMs ?? DEFAULT_REPORT_MS, "reportMs");
  }

  negotiation(options: { nackNegotiated: boolean; offerFec: boolean; answerFec: boolean }): void {
    if (this.closed) {
      return;
    }
    const line = [
      `latency opus ${this.profile} negotiation`,
      `nackNegotiated=${options.nackNegotiated ? 1 : 0}`,
      `offerFec=${options.offerFec ? 1 : 0}`,
      `answerFec=${options.answerFec ? 1 : 0}`,
    ].join(" ");
    try {
      this.log(line);
    } catch {
      // Diagnostics must not interrupt negotiation.
    }
  }

  start(now: number): void {
    if (this.closed) {
      return;
    }
    this.telemetry.clear();
    this.stats = emptyStats();
    this.active = true;
    this.lastPollAt = now;
    this.windowStartedAt = now;
    this.rtpIdleMs = undefined;
  }

  tick(now: number, rtpIdleMs?: number): void {
    if (!this.active || this.closed) {
      return;
    }
    this.rtpIdleMs = rtpIdleMs;
    const reportDue = now - this.windowStartedAt >= this.reportMs;
    if (now - this.lastPollAt >= this.pollMs || reportDue) {
      this.poll();
      this.lastPollAt = now;
    }
    if (reportDue) {
      this.report(now, false);
    }
  }

  close(now: number, rtpIdleMs?: number): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    if (!this.active) {
      return;
    }
    if (rtpIdleMs !== undefined) {
      this.rtpIdleMs = rtpIdleMs;
    }
    this.active = false;
    this.poll();
    this.report(now, true);
  }

  private poll(): void {
    const events = this.telemetry.snapshot();
    this.stats.telemetryLost += this.telemetry.droppedEventCount;
    this.telemetry.clear();
    for (const event of events) {
      this.add(event);
    }
  }

  private add(event: LatencyEvent): void {
    switch (event.event) {
      case "rtp.receive":
        this.stats.rtp += 1;
        break;
      case "rtp.gap":
        this.stats.gapSeq += event.value ?? 0;
        break;
      case "reorder.release":
        if (event.detail === "loss") {
          this.stats.lossEmitted += 1;
        } else if (event.detail === "resync" || event.detail?.startsWith("resync:")) {
          this.stats.reorderResync += 1;
          if (event.detail?.startsWith("resync:")) {
            this.stats.reorderResyncLast = event.detail.slice("resync:".length);
          }
        }
        break;
      case "playback.write":
        this.stats.writes += 1;
        break;
      case "rebuffer":
        this.stats.rebuffer += 1;
        break;
      case "drop":
        this.stats.drop += 1;
        this.stats.dropMs += event.value ?? 0;
        break;
      case "resync":
        this.stats.resync += 1;
        break;
      case "decode.plc":
        this.stats.plc += 1;
        break;
      case "decode.fec":
        this.stats.fec += 1;
        break;
      case "nack.request":
        this.stats.nackReq += 1;
        this.stats.nackSeq += event.value ?? 0;
        break;
      case "nack.recovery":
        this.stats.nackRec += 1;
        break;
      case "playback.drain":
        if (event.value !== undefined) {
          this.stats.drainTotalMs += event.value;
          this.stats.drainCount += 1;
          this.stats.drainMaxMs = Math.max(this.stats.drainMaxMs ?? 0, event.value);
        }
        break;
      default:
        break;
    }
    if ((event.event === "playback.write" || event.event === "playback.drain") && event.rate !== undefined) {
      this.stats.rateLast = event.rate;
      this.stats.rateMin = Math.min(this.stats.rateMin ?? Number.POSITIVE_INFINITY, event.rate);
      this.stats.rateMax = Math.max(this.stats.rateMax ?? Number.NEGATIVE_INFINITY, event.rate);
    }
    if (event.queueMs !== undefined) {
      this.stats.qLastMs = event.queueMs;
      this.stats.qMaxMs = Math.max(this.stats.qMaxMs ?? 0, event.queueMs);
    }
  }

  private report(now: number, final: boolean): void {
    const stats = this.stats;
    const windowMs = Math.max(0, Math.round(now - this.windowStartedAt));
    const drainAvgMs = stats.drainCount === 0 ? undefined : stats.drainTotalMs / stats.drainCount;
    const parts = [
      `latency opus ${this.profile}`,
      ...(final ? ["final=true"] : []),
      `window=${windowMs}ms`,
      `rtp=${stats.rtp}`,
      `rtpIdleMs=${decimal(this.rtpIdleMs, 1)}`,
      `gapSeq=${stats.gapSeq}`,
      `writes=${stats.writes}`,
      `rebuffer=${stats.rebuffer}`,
      `drop=${stats.drop}`,
      `dropMs=${compact(stats.dropMs)}`,
      `resync=${stats.resync}`,
      `reorderResync=${stats.reorderResync}`,
      `reorderResyncLast=${stats.reorderResyncLast ?? "n/a"}`,
      `lossEmitted=${stats.lossEmitted}`,
      `plc=${stats.plc}`,
      `fec=${stats.fec}`,
      `nackReq=${stats.nackReq}`,
      `nackSeq=${stats.nackSeq}`,
      `nackRec=${stats.nackRec}`,
      `qLastMs=${decimal(stats.qLastMs, 1)}`,
      `qMaxMs=${decimal(stats.qMaxMs, 1)}`,
      `drainAvgMs=${decimal(drainAvgMs, 2)}`,
      `drainMaxMs=${decimal(stats.drainMaxMs, 2)}`,
      `rateLast=${decimal(stats.rateLast, 5)}`,
      `rateMin=${decimal(stats.rateMin, 5)}`,
      `rateMax=${decimal(stats.rateMax, 5)}`,
      ...(stats.telemetryLost > 0 ? [`telemetryLost=${stats.telemetryLost}`] : []),
    ];
    this.stats = emptyStats();
    this.windowStartedAt = now;
    try {
      this.log(parts.join(" "));
    } catch {
      // Diagnostics must not interrupt the media path.
    }
  }
}
