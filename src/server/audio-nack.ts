import {
  GenericNack,
  RtcpTransportLayerFeedback,
  type RTCRtpReceiver,
} from "werift";

const NACK_DELAY_MS = 20;
const NACK_RETRY_MS = 25;
const NACK_MAX_ATTEMPTS = 4;
const NACK_MARGIN_MS = 40;
const MAX_SEQUENCES_PER_REPORT = 32;
const SEQUENCE_MASK = 0xffff;

export type MissingSequences = {
  nextSeq: number;
  oldestSeq: number;
};

export type NackManagerOptions = {
  enabled: boolean;
  delayMs?: number;
  retryMs?: number;
  marginMs?: number;
  frameMs?: number;
  onWarning?: (error: Error) => void;
  createFeedback?: (nack: GenericNack) => RtcpTransportLayerFeedback;
};

type PendingNack = {
  attempts: number;
  nextAttempt: number;
};

export class NackManager {
  private readonly receiver: RTCRtpReceiver;
  private readonly enabled: boolean;
  private readonly delayMs: number;
  private readonly retryMs: number;
  private readonly marginMs: number;
  private readonly frameMs: number;
  private readonly onWarning: ((error: Error) => void) | undefined;
  private readonly createFeedback: (nack: GenericNack) => RtcpTransportLayerFeedback;
  private readonly pending = new Map<number, PendingNack>();
  private readonly settled = new Set<number>();
  private readonly requested = new Set<number>();
  private mediaSourceSsrc: number | undefined;
  private closed = false;

  constructor(receiver: RTCRtpReceiver, options: NackManagerOptions) {
    this.receiver = receiver;
    this.enabled = options.enabled;
    this.delayMs = options.delayMs ?? NACK_DELAY_MS;
    this.retryMs = options.retryMs ?? NACK_RETRY_MS;
    this.marginMs = options.marginMs ?? NACK_MARGIN_MS;
    this.frameMs = options.frameMs ?? 20;
    this.onWarning = options.onWarning;
    this.createFeedback = options.createFeedback ?? ((nack) => new RtcpTransportLayerFeedback({ feedback: nack }));
  }

  evaluate(missing: MissingSequences | null, ssrc: number | undefined, now: number, playoutDeadline?: number, estimatedRttMs?: number): void {
    if (!this.enabled || this.closed || ssrc === undefined) {
      return;
    }

    const mediaSourceSsrc = ssrc >>> 0;
    if (this.mediaSourceSsrc !== undefined && this.mediaSourceSsrc !== mediaSourceSsrc) {
      this.reset();
    }
    this.mediaSourceSsrc = mediaSourceSsrc;

    const sequences = missing ? sequenceRange(missing) : [];
    if (sequences.length === 0) {
      this.pending.clear();
      this.settled.clear();
      this.requested.clear();
      return;
    }

    const active = new Set(sequences);
    for (const seq of this.pending.keys()) {
      if (!active.has(seq)) {
        this.pending.delete(seq);
      }
    }
    for (const seq of this.settled) {
      if (!active.has(seq)) {
        this.settled.delete(seq);
      }
    }
    for (const seq of this.requested) {
      if (!active.has(seq)) {
        this.requested.delete(seq);
      }
    }
    for (const seq of sequences) {
      if (!this.pending.has(seq) && !this.settled.has(seq)) {
        this.pending.set(seq, { attempts: 0, nextAttempt: now + this.delayMs });
      }
    }

    const due: number[] = [];
    const firstMissingSeq = sequences[0] ?? 0;
    for (const [seq, state] of this.pending) {
      if (now < state.nextAttempt) {
        continue;
      }
      if (playoutDeadline === undefined || estimatedRttMs === undefined || !Number.isFinite(estimatedRttMs)) {
        continue;
      }
      const packetOffset = (seq - firstMissingSeq) & SEQUENCE_MASK;
      const packetDeadline = playoutDeadline + packetOffset * this.frameMs;
      const playoutMarginMs = packetDeadline - now;
      if (estimatedRttMs + this.marginMs >= playoutMarginMs) {
        continue;
      }
      due.push(seq);
    }

    for (let offset = 0; offset < due.length && !this.closed; offset += MAX_SEQUENCES_PER_REPORT) {
      const lost = due.slice(offset, offset + MAX_SEQUENCES_PER_REPORT);
      const nack = new GenericNack({ senderSsrc: this.receiver.rtcpSsrc, mediaSourceSsrc, lost });
      let feedback: RtcpTransportLayerFeedback;
      try {
        feedback = this.createFeedback(nack);
      } catch (error) {
        this.warn(error);
        continue;
      }

      for (const seq of lost) {
        this.requested.add(seq);
        const state = this.pending.get(seq);
        if (!state) {
          continue;
        }
        state.attempts += 1;
        if (state.attempts >= NACK_MAX_ATTEMPTS) {
          this.pending.delete(seq);
          this.settled.add(seq);
        } else {
          state.nextAttempt = now + this.retryMs;
        }
      }
      this.send(feedback);
    }
  }

  resolve(seq: number): boolean {
    seq &= SEQUENCE_MASK;
    const requested = this.requested.delete(seq);
    if (this.pending.delete(seq)) {
      this.settled.add(seq);
    }
    if (requested) {
      this.settled.add(seq);
      return true;
    }
    return false;
  }

  markLoss(seq: number): void {
    if (!this.enabled || this.closed) {
      return;
    }
    seq &= SEQUENCE_MASK;
    this.pending.delete(seq);
    this.requested.delete(seq);
    this.settled.add(seq);
  }

  reset(): void {
    this.pending.clear();
    this.settled.clear();
    this.requested.clear();
    this.mediaSourceSsrc = undefined;
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.reset();
  }

  private send(feedback: RtcpTransportLayerFeedback): void {
    try {
      const sending = this.receiver.transport.sendRtcp([feedback]);
      void Promise.resolve(sending).catch((error: unknown) => {
        this.warn(error);
      });
    } catch (error) {
      this.warn(error);
    }
  }

  private warn(value: unknown): void {
    const error = value instanceof Error ? value : new Error(String(value));
    try {
      this.onWarning?.(error);
    } catch {
      // Warning reporting must not create an unhandled rejection or escape evaluate().
    }
  }
}

function sequenceRange(missing: MissingSequences): number[] {
  const nextSeq = missing.nextSeq & SEQUENCE_MASK;
  const oldestSeq = missing.oldestSeq & SEQUENCE_MASK;
  const count = (oldestSeq - nextSeq) & SEQUENCE_MASK;
  return Array.from({ length: count }, (_, index) => (nextSeq + index) & SEQUENCE_MASK);
}
