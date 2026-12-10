import { FLAC_MAX_BUFFER_MS, FRAME_BYTES, FRAME_CHANNELS, FRAME_MS, FRAME_SAMPLES, SAMPLE_RATE } from "../shared/constants.ts";
import { withTimeout } from "../shared/async.ts";
import type { LatencyTelemetry } from "../shared/latency.ts";
import type { PcmBlock } from "../shared/media.ts";
import { sleep } from "../shared/sleep.ts";
import type { Playback } from "./playback.ts";

const MAX_BUFFER_SAMPLES = FLAC_MAX_BUFFER_MS * SAMPLE_RATE / 1_000;
const MIN_RATE = 0.998;
const MAX_RATE = 1.002;

export interface DriftControl {
  readonly maxAdjustment: number;
  readonly correctionMs: number;
  readonly deadbandMs: number;
  readonly smoothing: number;
}

export const OPUS_DRIFT_CONTROL: Readonly<DriftControl> = Object.freeze({
  maxAdjustment: 0.008,
  correctionMs: 5_000,
  deadbandMs: 5,
  smoothing: 0.25,
});

interface QueueItem {
  readonly pcm: Buffer;
  readonly sampleCount: number;
  discontinuity: boolean;
  offset: number;
}

export interface PcmPlayerOptions {
  playback: Playback;
  targetMs: number;
  maxBufferMs?: number;
  writeTimeoutMs?: number;
  telemetry?: LatencyTelemetry;
  driftControl?: DriftControl;
  overflow?: "resync" | "error";
  onError?: (err: Error) => void;
}

export class PcmPlayer {
  private readonly playback: Playback;
  private readonly targetSamples: number;
  private readonly maxBufferSamples: number;
  private readonly writeTimeoutMs: number | undefined;
  private readonly telemetry: LatencyTelemetry | undefined;
  private readonly driftControl: DriftControl | undefined;
  private readonly overflow: "resync" | "error";
  private readonly onError: ((err: Error) => void) | undefined;
  private readonly queue: QueueItem[] = [];
  private queuedSamples = 0;
  private active = false;
  private finishing = false;
  private abortedFlag = false;
  private finished = false;
  private pump: Promise<void> | undefined;
  private wake: (() => void) | undefined;
  private wakeTimer: ReturnType<typeof setTimeout> | undefined;
  private started = false;
  private nextAt = 0;
  private outputPending = false;
  private playbackRate = 1;
  private rateCarry = 0;
  private lastRateUpdate = performance.now();
  private nextSourceIndex: number | undefined;
  private rebufferCount = 0;
  private droppedBlockCount = 0;

  constructor(options: PcmPlayerOptions) {
    this.playback = options.playback;
    this.targetSamples = Math.round(options.targetMs * SAMPLE_RATE / 1000);
    this.maxBufferSamples = options.maxBufferMs === undefined ? MAX_BUFFER_SAMPLES : Math.round(options.maxBufferMs * SAMPLE_RATE / 1000);
    this.writeTimeoutMs = options.writeTimeoutMs;
    this.telemetry = options.telemetry;
    this.driftControl = options.driftControl;
    this.overflow = options.overflow ?? "resync";
    this.onError = options.onError;
  }

  get aborted(): boolean {
    return this.abortedFlag;
  }

  get bufferedSamples(): number {
    return this.queuedSamples;
  }

  get rate(): number {
    return this.playbackRate;
  }

  get rebuffers(): number {
    return this.rebufferCount;
  }

  get droppedBlocks(): number {
    return this.droppedBlockCount;
  }

  get playoutDeadline(): number | undefined {
    if (!this.started || this.nextAt === undefined) {
      return undefined;
    }
    // Count the consumed output only while it is pending; after its write, nextAt already includes it.
    return nextMissingPlayoutDeadline(this.nextAt, this.queuedSamples, this.playbackRate, this.rateCarry, this.outputPending);
  }

  enqueue(block: PcmBlock): void {
    if (this.abortedFlag || this.finishing || this.finished || block.sampleCount === 0) {
      return;
    }
    if (!Number.isSafeInteger(block.sampleIndex) || block.sampleIndex < 0 || !Number.isInteger(block.sampleCount) || block.sampleCount <= 0 || block.pcm.byteLength !== block.sampleCount * FRAME_CHANNELS * 2) {
      this.fail(new Error("invalid PCM block"));
      return;
    }
    if (this.nextSourceIndex !== undefined && block.sampleIndex !== this.nextSourceIndex && !block.discontinuity) {
      this.fail(new Error("non-contiguous PCM timeline"));
      return;
    }
    this.nextSourceIndex = block.sampleIndex + block.sampleCount;
    this.queue.push({ pcm: ownPcm(block.pcm), sampleCount: block.sampleCount, discontinuity: !!block.discontinuity, offset: 0 });
    this.queuedSamples += block.sampleCount;
    if (this.queuedSamples > this.maxBufferSamples) {
      if (this.overflow === "error") {
        this.fail(new Error("PCM queue overflow"));
        return;
      }
      this.resync();
    }
    this.signal();
  }

  resync(maxSamples = this.targetSamples): void {
    if (this.abortedFlag || this.finished) {
      return;
    }
    if (!Number.isSafeInteger(maxSamples) || maxSamples < 0) {
      throw new RangeError("resync limit must be a non-negative safe integer");
    }
    this.dropTo(maxSamples);
    if (maxSamples === 0) {
      this.nextSourceIndex = undefined;
    }
    const head = this.queue[0];
    if (head) {
      head.discontinuity = true;
    }
    this.started = false;
    this.nextAt = 0;
    this.outputPending = false;
    this.playbackRate = 1;
    this.rateCarry = 0;
    this.lastRateUpdate = performance.now();
    this.telemetry?.mark("resync", {
      queueMs: this.queuedSamples * 1000 / SAMPLE_RATE,
      rate: this.playbackRate,
    });
    this.signal();
  }

  activate(): void {
    if (this.abortedFlag || this.finished || this.active) {
      return;
    }
    this.active = true;
    this.pump = this.run();
    void this.pump.catch((err) => this.fail(err instanceof Error ? err : new Error(String(err))));
    this.signal();
  }

  async finish(): Promise<void> {
    if (this.abortedFlag || this.finished) {
      return;
    }
    this.finishing = true;
    if (!this.active) {
      this.activate();
    }
    this.signal();
    if (this.pump) {
      await this.pump;
    }
    if (!this.abortedFlag) {
      await this.playback.finish();
      this.finished = true;
    }
  }

  close(): void {
    if (this.finished || this.abortedFlag) {
      return;
    }
    this.abort("closed");
  }

  abort(_reason?: string): void {
    if (this.abortedFlag || this.finished) {
      return;
    }
    this.abortedFlag = true;
    this.queue.splice(0);
    this.queuedSamples = 0;
    this.playback.abort();
    this.signal();
  }

  private async run(): Promise<void> {
    while (!this.abortedFlag) {
      if (this.finishing && this.queuedSamples === 0) {
        return;
      }
      if (!this.started && this.queuedSamples < this.targetSamples && !this.finishing) {
        await this.waitForWork();
        continue;
      }
      if (this.queuedSamples === 0) {
        if (this.finishing) {
          return;
        }
        if (this.started) {
          const deadline = this.playoutDeadline;
          if (deadline !== undefined && performance.now() < deadline) {
            await this.waitForWork(deadline);
            continue;
          }
          this.rebuffer();
        }
        await this.waitForWork();
        continue;
      }
      if (!this.started) {
        this.started = true;
        this.nextAt = performance.now();
        this.lastRateUpdate = this.nextAt;
      }
      this.updateRate();
      const previousCarry = this.rateCarry;
      const wanted = this.consumeCount();
      if (!this.finishing && this.queuedSamples < wanted) {
        this.rateCarry = previousCarry;
        const deadline = this.playoutDeadline;
        if (deadline !== undefined && performance.now() < deadline) {
          await this.waitForWork(deadline);
        } else {
          this.rebuffer();
          await this.waitForWork();
        }
        continue;
      }
      const available = Math.min(wanted, this.queuedSamples);
      if (available <= 0) {
        continue;
      }
      const consumed = this.consume(available);
      if (consumed.discontinuity) {
        this.playbackRate = 1;
        this.rateCarry = 0;
        this.nextAt = performance.now();
      }
      const outputSamples = this.finishing && available < wanted ? available : FRAME_SAMPLES;
      const output = resample(consumed.pcm, available, outputSamples);
      this.outputPending = true;
      const now = performance.now();
      if (this.nextAt < now || this.nextAt > now + 1000) {
        this.nextAt = now;
      }
      const delay = this.nextAt - now;
      if (delay > 1) {
        await sleep(delay);
      }
      if (this.abortedFlag) {
        return;
      }
      const writeStartedAt = this.telemetry?.enabled ? performance.now() : undefined;
      const write = Promise.resolve(this.playback.write(output));
      this.telemetry?.mark("playback.write", {
        queueMs: this.queuedSamples * 1000 / SAMPLE_RATE,
        deadline: this.nextAt,
        rate: this.playbackRate,
      });
      if (this.writeTimeoutMs === undefined) {
        await write;
      } else {
        await withTimeout(write, this.writeTimeoutMs, "playback write timed out", "playback_error");
      }
      this.telemetry?.mark("playback.drain", {
        queueMs: this.queuedSamples * 1000 / SAMPLE_RATE,
        rate: this.playbackRate,
        ...(writeStartedAt === undefined ? {} : { value: performance.now() - writeStartedAt }),
      });
      this.outputPending = false;
      this.nextAt += outputSamples * 1000 / SAMPLE_RATE;
      if (this.finishing && this.queuedSamples === 0) {
        return;
      }
    }
  }

  private rebuffer(): void {
    this.started = false;
    this.nextAt = 0;
    this.outputPending = false;
    this.playbackRate = 1;
    this.rateCarry = 0;
    this.rebufferCount += 1;
    this.telemetry?.mark("rebuffer", {
      queueMs: this.queuedSamples * 1000 / SAMPLE_RATE,
      value: this.rebufferCount,
    });
  }

  private updateRate(): void {
    const now = performance.now();
    if (now - this.lastRateUpdate < 1000) {
      return;
    }
    this.lastRateUpdate = now;
    const error = this.queuedSamples - this.targetSamples;
    this.playbackRate = nextPlaybackRate(this.playbackRate, error, this.targetSamples, this.driftControl);
  }

  private consumeCount(): number {
    const next = nextConsumption(this.playbackRate, this.rateCarry);
    this.rateCarry = next.carry;
    return next.count;
  }

  private consume(count: number): { pcm: Buffer; discontinuity: boolean } {
    const first = this.queue[0];
    if (!first) {
      throw new Error("PCM queue underflow");
    }
    if (first.sampleCount - first.offset >= count) {
      const start = first.offset * FRAME_CHANNELS * 2;
      const pcm = first.pcm.subarray(start, start + count * FRAME_CHANNELS * 2);
      const discontinuity = first.discontinuity;
      first.discontinuity = false;
      first.offset += count;
      this.queuedSamples -= count;
      if (first.offset === first.sampleCount) {
        this.queue.shift();
      }
      return { pcm, discontinuity };
    }
    const parts: Buffer[] = [];
    let remaining = count;
    let discontinuity = false;
    while (remaining > 0) {
      const item = this.queue[0];
      if (!item) {
        throw new Error("PCM queue underflow");
      }
      discontinuity ||= item.discontinuity;
      item.discontinuity = false;
      const available = item.sampleCount - item.offset;
      const take = Math.min(available, remaining);
      const start = item.offset * FRAME_CHANNELS * 2;
      parts.push(item.pcm.subarray(start, start + take * FRAME_CHANNELS * 2));
      item.offset += take;
      remaining -= take;
      this.queuedSamples -= take;
      if (item.offset === item.sampleCount) {
        this.queue.shift();
      }
    }
    return { pcm: parts.length === 1 && parts[0]?.length === count * 4 ? parts[0] : Buffer.concat(parts), discontinuity };
  }

  private dropTo(maxSamples: number): void {
    let remaining = Math.max(0, this.queuedSamples - maxSamples);
    let droppedSamples = 0;
    while (remaining > 0) {
      const first = this.queue[0];
      if (!first) {
        throw new Error("PCM queue underflow");
      }
      const available = first.sampleCount - first.offset;
      const dropped = Math.min(available, remaining);
      first.offset += dropped;
      this.queuedSamples -= dropped;
      remaining -= dropped;
      droppedSamples += dropped;
      this.droppedBlockCount += 1;
      if (first.offset === first.sampleCount) {
        this.queue.shift();
      }
    }
    if (droppedSamples > 0) {
      this.telemetry?.mark("drop", {
        value: droppedSamples * 1000 / SAMPLE_RATE,
        queueMs: this.queuedSamples * 1000 / SAMPLE_RATE,
      });
    }
  }

  private waitForWork(deadline?: number): Promise<void> {
    return new Promise((resolve) => {
      const delay = deadline === undefined ? undefined : Math.max(0, deadline - performance.now());
      if (delay === 0) {
        resolve();
        return;
      }
      this.wake = resolve;
      if (delay !== undefined) {
        this.wakeTimer = setTimeout(() => {
          this.wake = undefined;
          this.wakeTimer = undefined;
          resolve();
        }, delay);
      }
    });
  }

  private signal(): void {
    const notify = this.wake;
    this.wake = undefined;
    if (this.wakeTimer !== undefined) {
      clearTimeout(this.wakeTimer);
      this.wakeTimer = undefined;
    }
    notify?.();
  }

  private fail(err: Error): void {
    if (this.abortedFlag || this.finished) {
      return;
    }
    this.abort(err.message);
    this.onError?.(err);
  }
}

export function createPcmPlayer(options: PcmPlayerOptions): PcmPlayer {
  return new PcmPlayer(options);
}

function nextPlaybackRate(currentRate: number, errorSamples: number, targetSamples: number, control?: DriftControl): number {
  if (control === undefined) {
    let desired = 1;
    if (Math.abs(errorSamples) > SAMPLE_RATE / 50) {
      desired = clamp(1 + errorSamples / targetSamples * 0.0005, MIN_RATE, MAX_RATE);
    }
    return clamp(currentRate + (desired - currentRate) * 0.1, MIN_RATE, MAX_RATE);
  }
  const minRate = 1 - control.maxAdjustment;
  const maxRate = 1 + control.maxAdjustment;
  const deadbandSamples = control.deadbandMs * SAMPLE_RATE / 1000;
  let desired = 1;
  if (Math.abs(errorSamples) > deadbandSamples) {
    desired = clamp(1 + errorSamples / (SAMPLE_RATE * (control.correctionMs / 1000)), minRate, maxRate);
  }
  return clamp(currentRate + (desired - currentRate) * control.smoothing, minRate, maxRate);
}

function nextConsumption(playbackRate: number, rateCarry: number): { count: number; carry: number } {
  const exact = FRAME_SAMPLES * playbackRate + rateCarry;
  const count = clamp(Math.round(exact), 1, FRAME_SAMPLES * 2);
  return { count, carry: exact - count };
}

function nextMissingPlayoutDeadline(nextAt: number, queuedSamples: number, playbackRate: number, rateCarry: number, outputPending: boolean): number {
  let remaining = queuedSamples;
  let carry = rateCarry;
  let completeFrames = 0;
  while (remaining > 0) {
    const next = nextConsumption(playbackRate, carry);
    carry = next.carry;
    if (remaining < next.count) {
      break;
    }
    remaining -= next.count;
    completeFrames += 1;
  }
  return nextAt + (completeFrames + (outputPending ? 1 : 0)) * FRAME_MS;
}

function ownPcm(pcm: Uint8Array): Buffer {
  if (Buffer.isBuffer(pcm)) {
    return pcm;
  }
  if (pcm.byteOffset !== 0 || pcm.byteLength !== pcm.buffer.byteLength) {
    return Buffer.from(pcm);
  }
  return Buffer.from(pcm.buffer, 0, pcm.byteLength);
}

function resample(pcm: Buffer, inputSamples: number, outputSamples: number): Buffer {
  if (inputSamples === outputSamples) {
    return pcm;
  }
  const out = Buffer.allocUnsafe(outputSamples * 4);
  const input = pcm.byteOffset % 2 === 0
    ? new Int16Array(pcm.buffer, pcm.byteOffset, inputSamples * 2)
    : undefined;
  const output = out.byteOffset % 2 === 0
    ? new Int16Array(out.buffer, out.byteOffset, outputSamples * 2)
    : undefined;
  for (let i = 0; i < outputSamples; i += 1) {
    const position = i * inputSamples / outputSamples;
    const left = Math.floor(position);
    const right = Math.min(left + 1, inputSamples - 1);
    const fraction = position - left;
    for (let channel = 0; channel < 2; channel += 1) {
      const a = input ? input[left * 2 + channel]! : pcm.readInt16LE(left * 4 + channel * 2);
      const b = input ? input[right * 2 + channel]! : pcm.readInt16LE(right * 4 + channel * 2);
      const value = Math.round(a + (b - a) * fraction);
      const clamped = Math.max(-32768, Math.min(32767, value));
      if (output) {
        output[i * 2 + channel] = clamped;
      } else {
        out.writeInt16LE(clamped, i * 4 + channel * 2);
      }
    }
  }
  return out;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export const PCM_PLAYER_TESTING = { nextMissingPlayoutDeadline, nextPlaybackRate, resample };

export const PCM_PLAYER_CONSTANTS = {
  MAX_BUFFER_SAMPLES,
  FRAME_BYTES,
};
