import { FRAME_SAMPLES, REORDER_WINDOW_MS } from "../shared/constants.ts";

const SEQUENCE_HALF_RANGE = 0x8000;
const TIMESTAMP_HALF_RANGE = 0x80000000;
const MAX_LOSS_EVENTS = 10;
export const MAX_REORDER_PACKETS = 256;

export type ReorderResyncReason =
  | "long-gap"
  | "timestamp-discontinuity"
  | "sequence-jump"
  | "timestamp-jump";

export type ReorderEvent =
  | { kind: "media"; seq: number; timestamp: number; payload: Buffer }
  | { kind: "loss"; seq: number; timestamp: number; nextPayload?: Buffer }
  | { kind: "resync"; seq: number; timestamp: number; reason: ReorderResyncReason };

type ReorderSlot = {
  seq: number;
  timestamp: number;
  payload: Buffer | null;
};

export function seqDelta(from: number, to: number): number {
  const raw = (to - from) & 0xffff;
  return raw >= SEQUENCE_HALF_RANGE ? raw - 0x10000 : raw;
}

function forward16(from: number, to: number): number {
  return (to - from) & 0xffff;
}

function forward32(from: number, to: number): number {
  return (to - from) >>> 0;
}

export class ReorderBuffer {
  private nextSeq: number | null = null;
  private nextTimestamp: number | null = null;
  private slots = new Map<number, ReorderSlot>();
  private startupSince: number | null = null;
  private gapSince: number | null = null;
  private readonly now: () => number;
  private readonly windowMs: number;
  private readonly timestampStep: number;

  constructor(now: () => number = () => performance.now(), windowMs = REORDER_WINDOW_MS, timestampStep = FRAME_SAMPLES) {
    this.now = now;
    this.windowMs = windowMs;
    this.timestampStep = timestampStep;
  }

  push(seq: number, timestamp: number, payload: Buffer): ReorderEvent[] {
    seq &= 0xffff;
    timestamp >>>= 0;
    const at = this.now();

    if (this.nextSeq === null || this.nextTimestamp === null) {
      this.nextSeq = seq;
      this.nextTimestamp = timestamp;
      this.startupSince = at;
    } else {
      const delta = seqDelta(this.nextSeq, seq);
      if (delta < 0) {
        const pastTimestamp = (this.nextTimestamp + delta * this.timestampStep) >>> 0;
        if (timestamp === pastTimestamp) {
          if (this.startupSince === null) {
            return [];
          }
          this.nextSeq = seq;
          this.nextTimestamp = timestamp;
        }
        // Otherwise the sequence jump is ambiguous. Leave the anchor unchanged so
        // releaseGap can resync without emitting a sequence-sized run of losses.
      }
    }

    const slot = { seq, timestamp, payload };
    if (!this.slots.has(seq) && this.slots.size >= MAX_REORDER_PACKETS) {
      return this.resyncOverflow(slot);
    }
    this.slots.set(seq, slot);
    return this.drain(at);
  }

  tick(at = this.now(), playoutDeadline?: number): ReorderEvent[] {
    return this.drain(at, false, playoutDeadline);
  }

  missing(max = 32): { nextSeq: number; oldestSeq: number } | null {
    if (this.nextSeq === null || !this.startupComplete(this.now(), false)) {
      return null;
    }
    if (Number.isNaN(max) || max <= 0) {
      return null;
    }

    // Startup can finish before drain runs. Inspect past contiguous slots without
    // consuming them so the result still identifies the first actual gap.
    let nextSeq = this.nextSeq;
    for (let count = 0; count <= this.slots.size && this.slots.has(nextSeq); count++) {
      nextSeq = (nextSeq + 1) & 0xffff;
    }
    const oldest = this.oldest(nextSeq);
    if (oldest === null) {
      return null;
    }
    const gapPackets = forward16(nextSeq, oldest.seq);
    if (gapPackets === 0 || gapPackets >= SEQUENCE_HALF_RANGE) {
      return null;
    }

    const limit = Math.min(Math.floor(max), SEQUENCE_HALF_RANGE - 1);
    const count = Math.min(gapPackets, limit);
    if (count < 1) {
      return null;
    }
    // oldestSeq is an exclusive horizon. A long gap is truncated so one result
    // describes at most max sequence numbers for NACK.
    return { nextSeq, oldestSeq: (nextSeq + count) & 0xffff };
  }

  reset(): void {
    this.nextSeq = null;
    this.nextTimestamp = null;
    this.slots.clear();
    this.startupSince = null;
    this.gapSince = null;
  }

  covers(seq: number): boolean {
    seq &= 0xffff;
    if (this.slots.has(seq)) {
      return true;
    }
    if (this.nextSeq === null) {
      return false;
    }
    return seqDelta(seq, this.nextSeq) > 0;
  }

  flush(last?: { seq: number; timestamp: number }): ReorderEvent[] {
    const out: ReorderEvent[] = [];
    if (last && this.nextSeq !== null && !this.covers(last.seq)) {
      const seq = (last.seq + 1) & 0xffff;
      if (!this.slots.has(seq) && this.slots.size >= MAX_REORDER_PACKETS) {
        // Preserve forced flush semantics without exceeding the storage bound.
        out.push(...this.drain(this.now(), true));
      }
      if (!this.covers(last.seq)) {
        this.slots.set(seq, {
          seq,
          timestamp: (last.timestamp + this.timestampStep) >>> 0,
          payload: null,
        });
      }
    }
    out.push(...this.drain(this.now(), true));
    return out;
  }

  private startupComplete(at: number, force: boolean): boolean {
    if (this.startupSince === null) {
      return true;
    }
    if (!force && this.slots.size < MAX_REORDER_PACKETS && at - this.startupSince < this.windowMs) {
      return false;
    }
    this.startupSince = null;
    return true;
  }

  private drain(at: number, force = false, playoutDeadline?: number): ReorderEvent[] {
    const out: ReorderEvent[] = [];
    if (this.nextSeq === null || this.nextTimestamp === null) {
      return out;
    }
    if (!this.startupComplete(at, force)) {
      return out;
    }

    this.takeContiguous(out);
    this.updateGapSince(at);
    if (force) {
      while (this.slots.size > 0) {
        this.releaseGap(out, true);
      }
      this.updateGapSince(at);
    } else if (this.slots.size > 0 && this.shouldReleaseGap(at, playoutDeadline)) {
      // A normal tick resolves at most one gap. In particular, a multi-packet
      // gap advances by one 20 ms loss instead of being drained in a burst.
      this.releaseGap(out, false);
      this.updateGapSince(at);
    }
    return out;
  }

  private shouldReleaseGap(at: number, playoutDeadline?: number): boolean {
    if (playoutDeadline !== undefined) {
      return at >= playoutDeadline;
    }
    return this.gapSince !== null && at - this.gapSince >= this.windowMs;
  }

  private updateGapSince(at: number): void {
    if (this.nextSeq === null || this.slots.size === 0) {
      this.gapSince = null;
    } else {
      this.gapSince ??= at;
    }
  }

  private releaseGap(out: ReorderEvent[], force: boolean): void {
    if (this.nextSeq === null || this.nextTimestamp === null) {
      return;
    }
    const oldest = this.oldest();
    if (oldest === null) {
      return;
    }
    const gapPackets = forward16(this.nextSeq, oldest.seq);
    const gapTicks = forward32(this.nextTimestamp, oldest.timestamp);

    if (gapPackets === 0) {
      this.takeContiguous(out);
      return;
    }
    if (gapPackets >= SEQUENCE_HALF_RANGE) {
      out.push({
        kind: "resync",
        seq: oldest.seq,
        timestamp: oldest.timestamp,
        reason: "sequence-jump",
      });
    } else if (gapTicks >= TIMESTAMP_HALF_RANGE) {
      out.push({
        kind: "resync",
        seq: oldest.seq,
        timestamp: oldest.timestamp,
        reason: "timestamp-jump",
      });
    } else if (gapTicks !== gapPackets * this.timestampStep) {
      out.push({
        kind: "resync",
        seq: oldest.seq,
        timestamp: oldest.timestamp,
        reason: "timestamp-discontinuity",
      });
    } else {
      let seq = this.nextSeq;
      let timestamp = this.nextTimestamp;
      const lossCount = force ? Math.min(gapPackets, MAX_LOSS_EVENTS) : 1;
      for (let index = 0; index < lossCount; index++) {
        out.push({
          kind: "loss",
          seq,
          timestamp,
          ...(index === lossCount - 1 && lossCount === gapPackets && oldest.payload !== null
            ? { nextPayload: oldest.payload }
            : {}),
        });
        seq = (seq + 1) & 0xffff;
        timestamp = (timestamp + this.timestampStep) >>> 0;
      }
      this.nextSeq = seq;
      this.nextTimestamp = timestamp;
      if (!force) {
        this.takeContiguous(out);
        return;
      }
      if (gapPackets > MAX_LOSS_EVENTS) {
        out.push({
          kind: "resync",
          seq: oldest.seq,
          timestamp: oldest.timestamp,
          reason: "long-gap",
        });
      }
    }

    this.nextSeq = oldest.seq;
    this.nextTimestamp = oldest.timestamp;
    this.takeContiguous(out);
  }

  private takeContiguous(out: ReorderEvent[]): void {
    while (this.nextSeq !== null && this.nextTimestamp !== null) {
      const slot = this.slots.get(this.nextSeq);
      if (slot === undefined) {
        break;
      }
      if (slot.timestamp !== this.nextTimestamp) {
        const timestampJump = forward32(this.nextTimestamp, slot.timestamp) >= TIMESTAMP_HALF_RANGE;
        out.push({
          kind: "resync",
          seq: slot.seq,
          timestamp: slot.timestamp,
          reason: timestampJump ? "timestamp-jump" : "timestamp-discontinuity",
        });
      }
      if (slot.payload) {
        out.push({
          kind: "media",
          seq: slot.seq,
          timestamp: slot.timestamp,
          payload: slot.payload,
        });
      }
      this.slots.delete(this.nextSeq);
      this.nextSeq = (this.nextSeq + 1) & 0xffff;
      this.nextTimestamp = (slot.timestamp + this.timestampStep) >>> 0;
    }
  }

  private resyncOverflow(slot: ReorderSlot): ReorderEvent[] {
    this.slots.clear();
    this.nextSeq = slot.seq;
    this.nextTimestamp = slot.timestamp;
    this.startupSince = null;
    this.gapSince = null;
    this.slots.set(slot.seq, slot);
    const out: ReorderEvent[] = [{
      kind: "resync",
      seq: slot.seq,
      timestamp: slot.timestamp,
      reason: "long-gap",
    }];
    this.takeContiguous(out);
    return out;
  }

  private oldest(origin = this.nextSeq ?? 0): ReorderSlot | null {
    let best: ReorderSlot | null = null;
    let bestDistance = 0;
    for (const slot of this.slots.values()) {
      const distance = forward16(origin, slot.seq);
      if (best === null || distance < bestDistance) {
        best = slot;
        bestDistance = distance;
      }
    }
    return best;
  }
}
