/// <reference lib="dom" />
import {
  BYTES_PER_SAMPLE_FRAME,
  FRAME_CHANNELS,
  PCM_BLOCK_SAMPLES,
  SAMPLE_RATE,
} from "../../shared/constants.ts";
import { isRecord } from "../../shared/guards.ts";

declare const sampleRate: number;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
  constructor(options?: AudioWorkletNodeOptions);
}
declare function registerProcessor(
  name: string,
  processor: new (options?: AudioWorkletNodeOptions) => AudioWorkletProcessor,
): void;

const OUTPUT_SAMPLE_RATE = SAMPLE_RATE;
const OUTPUT_CHANNELS = FRAME_CHANNELS;
const OUTPUT_BLOCK_SAMPLES = PCM_BLOCK_SAMPLES;
const RENDER_QUANTUM_SAMPLES = 128;

type PcmMessage = {
  type: "pcm";
  sampleCount: number;
  pcm: ArrayBuffer;
};

/** Convert the context's float PCM to fixed 48 kHz / s16le / stereo blocks. */
class SolocastPcmProcessor extends AudioWorkletProcessor {
  private readonly ratio: number;
  private buffer = new Uint8Array(OUTPUT_BLOCK_SAMPLES * BYTES_PER_SAMPLE_FRAME);
  private bufferedSamples = 0;
  private inputFrames = 0;
  private outputFrames = 0;
  private tail: Float32Array | undefined;
  private tailIndex = 0;
  private active = true;

  constructor(options?: AudioWorkletNodeOptions) {
    super(options);
    const processorOptions = options?.processorOptions as { inputSampleRate?: unknown } | undefined;
    const inputRate = processorOptions?.inputSampleRate;
    const resolvedInputRate = typeof inputRate === "number" ? inputRate : sampleRate;
    if (!Number.isFinite(resolvedInputRate) || resolvedInputRate <= 0) {
      throw new Error(`Invalid AudioContext sample rate: ${String(resolvedInputRate)}`);
    }
    this.ratio = resolvedInputRate / OUTPUT_SAMPLE_RATE;
    this.port.onmessage = (event: MessageEvent) => {
      if (isRecord(event.data) && event.data.type === "flush") {
        this.flush();
      }
    };
  }

  process(inputs: Float32Array[][]): boolean {
    if (!this.active) {
      return false;
    }
    const input = inputs[0] ?? [];
    const left = input[0];
    const right = input[1];
    const frameCount = left?.length ?? RENDER_QUANTUM_SAMPLES;
    if (frameCount === 0) {
      return true;
    }

    const hasTail = this.tail !== undefined;
    const history = hasTail ? 1 : 0;
    const combined = new Float32Array((frameCount + history) * OUTPUT_CHANNELS);
    const startIndex = hasTail ? this.tailIndex : this.inputFrames;
    if (this.tail) {
      combined.set(this.tail, 0);
    }
    const offset = history * OUTPUT_CHANNELS;
    for (let frame = 0; frame < frameCount; frame += 1) {
      const leftSample = left?.[frame] ?? 0;
      const rightSample = input.length === 1 ? leftSample : right?.[frame] ?? 0;
      combined[offset + frame * 2] = leftSample;
      combined[offset + frame * 2 + 1] = rightSample;
    }

    const endIndex = startIndex + frameCount + history;
    this.emitAvailable(combined, startIndex, endIndex, false);
    this.tail = combined.slice(combined.length - OUTPUT_CHANNELS);
    this.tailIndex = endIndex - 1;
    this.inputFrames += frameCount;
    return true;
  }

  private emitAvailable(combined: Float32Array, startIndex: number, endIndex: number, final: boolean): void {
    while (this.active) {
      const position = this.outputFrames * this.ratio;
      const base = Math.floor(position);
      if (base >= endIndex) {
        return;
      }
      if (base < startIndex) {
        throw new Error("PCM resampler lost input history");
      }
      const fraction = position - base;
      if (!final && fraction !== 0 && base + 1 >= endIndex) {
        return;
      }

      const nextBase = Math.min(base + 1, endIndex - 1);
      const leftIndex = (base - startIndex) * OUTPUT_CHANNELS;
      const rightIndex = (nextBase - startIndex) * OUTPUT_CHANNELS;
      const left = interpolate(combined[leftIndex] ?? 0, combined[rightIndex] ?? 0, fraction);
      const right = interpolate(combined[leftIndex + 1] ?? 0, combined[rightIndex + 1] ?? 0, fraction);
      this.writeSampleFrame(left, right);
      this.outputFrames += 1;
    }
  }

  private writeSampleFrame(left: number, right: number): void {
    const offset = this.bufferedSamples * BYTES_PER_SAMPLE_FRAME;
    writeInt16LE(this.buffer, offset, toInt16(left));
    writeInt16LE(this.buffer, offset + 2, toInt16(right));
    this.bufferedSamples += 1;
    if (this.bufferedSamples === OUTPUT_BLOCK_SAMPLES) {
      this.postBlock(this.buffer, OUTPUT_BLOCK_SAMPLES);
      this.buffer = new Uint8Array(OUTPUT_BLOCK_SAMPLES * BYTES_PER_SAMPLE_FRAME);
      this.bufferedSamples = 0;
    }
  }

  private flush(): void {
    if (!this.active) {
      return;
    }
    if (this.tail) {
      this.emitAvailable(this.tail, this.tailIndex, this.inputFrames, true);
    }
    if (this.bufferedSamples > 0) {
      const finalBuffer = this.buffer.slice(0, this.bufferedSamples * BYTES_PER_SAMPLE_FRAME);
      this.postBlock(finalBuffer, this.bufferedSamples);
      this.bufferedSamples = 0;
    }
    this.active = false;
    this.port.postMessage({ type: "flushed", inputFrames: this.inputFrames, outputFrames: this.outputFrames });
  }

  private postBlock(buffer: Uint8Array, sampleCount: number): void {
    const message: PcmMessage = {
      type: "pcm",
      sampleCount,
      pcm: buffer.buffer as ArrayBuffer,
    };
    this.port.postMessage(message, [message.pcm]);
  }
}

function interpolate(left: number, right: number, fraction: number): number {
  return left + (right - left) * fraction;
}

function toInt16(sample: number): number {
  const finite = Number.isNaN(sample) ? 0 : sample;
  const clipped = Math.max(-1, Math.min(1, finite));
  return Math.round(clipped < 0 ? clipped * 32_768 : clipped * 32_767);
}

function writeInt16LE(bytes: Uint8Array, offset: number, value: number): void {
  bytes[offset] = value & 0xff;
  bytes[offset + 1] = (value >> 8) & 0xff;
}

registerProcessor("solocast-pcm", SolocastPcmProcessor);
