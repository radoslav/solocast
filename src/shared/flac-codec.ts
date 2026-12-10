import {
  BYTES_PER_SAMPLE_FRAME,
  FLAC_BLOCK_SAMPLES,
  FRAME_BITS,
  FRAME_CHANNELS,
  SAMPLE_RATE,
} from "./constants.ts";
import { asError } from "./guards.ts";

export const FLAC_SAMPLE_RATE = SAMPLE_RATE;
export const FLAC_CHANNELS = FRAME_CHANNELS;
export const FLAC_BITS_PER_SAMPLE = FRAME_BITS;
export const FLAC_BYTES_PER_SAMPLE_FRAME = BYTES_PER_SAMPLE_FRAME;
export const FLAC_COMPRESSION_LEVEL = 5;
export const FLAC_BLOCK_SIZE = FLAC_BLOCK_SAMPLES;

const FLAC_MAX_FRAME_BLOCK_SIZE = 65_535;
const FLAC_MAX_AUDIO_BLOCK_SAMPLES = 0xffff_ffff;
const MAX_SAFE_SAMPLE_INDEX = BigInt(Number.MAX_SAFE_INTEGER);
const EMPTY_BYTES = new Uint8Array();

/** Structural equivalent of the conceptual binary init frame. */
export interface FlacInitBlock {
  readonly type: "init";
  readonly sampleIndex: bigint;
  readonly sampleCount: number;
  readonly payload: Uint8Array;
}

/** Structural equivalent of the conceptual binary audio frame. */
export interface FlacAudioBlock {
  readonly type: "audio";
  readonly sampleIndex: bigint;
  readonly sampleCount: number;
  readonly payload: Uint8Array;
}

/** Interleaved signed-16 little-endian stereo PCM at 48 kHz. */
export interface FlacPcmBlock {
  readonly sampleIndex: number;
  readonly sampleCount: number;
  readonly pcm: Uint8Array;
}

export type FlacDecoderBlock = FlacInitBlock | FlacAudioBlock;

export interface FlacEncoder {
  /** Native FLAC marker and all initial metadata, including STREAMINFO. */
  readonly init: FlacInitBlock;
  /** Next emitted sample index; the exclusive end index after finish(). */
  readonly sampleIndex: bigint;
  /** Encode complete stereo sample frames, returning zero or more FLAC frames. */
  encode(pcm: Uint8Array): FlacAudioBlock[];
  /** Flush delayed and final partial frames. */
  finish(): FlacAudioBlock[];
  /** Idempotently delete the native encoder and release callback references. */
  close(): void;
}

export interface FlacDecoder {
  /** Next required sample index. */
  readonly sampleIndex: bigint;
  /** Decode one init block or one complete audio block. Init returns an empty array. */
  decode(block: FlacDecoderBlock): FlacPcmBlock[];
  /** Finish native decoding and optionally verify the exclusive end sample index. */
  finish(endSampleIndex?: bigint): void;
  /** Idempotently delete the native decoder and release callback references. */
  close(): void;
}

export interface FlacModuleEvent {
  readonly type: string;
  readonly target: unknown;
}

interface FlacStreamMetadata {
  readonly sampleRate: number;
  readonly channels: number;
  readonly bitsPerSample: number;
}

interface FlacFrameMetadata extends FlacStreamMetadata {
  readonly blocksize: number;
  readonly number: number;
  readonly numberType: string;
}

interface FlacReadResult {
  readonly buffer: Uint8Array | undefined;
  readonly readDataLength: number;
  readonly error?: boolean;
}

/** The low-level libflacjs surface needed by the environment-neutral codec. */
export interface FlacModule {
  readonly variant?: string;
  isReady(): boolean;
  on(eventName: string, listener: (event: FlacModuleEvent) => void): void;
  off(eventName: string, listener: (event: FlacModuleEvent) => void): void;
  create_libflac_encoder(
    sampleRate: number,
    channels: number,
    bitsPerSample: number,
    compressionLevel: number,
    totalSamples: number,
    verify: boolean,
    blockSize: number,
  ): number;
  create_libflac_decoder(verify: boolean): number;
  init_encoder_stream(
    encoder: number,
    write: (
      data: Uint8Array,
      numberOfBytes: number,
      samples: number,
      currentFrame: number,
    ) => void | false,
  ): number;
  init_decoder_stream(
    decoder: number,
    read: (numberOfBytes: number) => FlacReadResult,
    write: (channels: Uint8Array[], frame: FlacFrameMetadata) => void | false,
    error: (code: number, description: string) => void,
    metadata: (metadata: FlacStreamMetadata | undefined) => void,
  ): number;
  FLAC__stream_encoder_process_interleaved(
    encoder: number,
    pcm: Int32Array,
    sampleCount: number,
  ): boolean;
  FLAC__stream_encoder_finish(encoder: number): boolean;
  FLAC__stream_encoder_get_state(encoder: number): number;
  FLAC__stream_encoder_delete(encoder: number): void;
  FLAC__stream_decoder_process_until_end_of_metadata(decoder: number): boolean;
  FLAC__stream_decoder_process_single(decoder: number): boolean;
  FLAC__stream_decoder_get_state(decoder: number): number;
  FLAC__stream_decoder_finish(decoder: number): boolean;
  FLAC__stream_decoder_delete(decoder: number): void;
}

export async function createFlacEncoder(flac: FlacModule): Promise<FlacEncoder> {
  await waitForReady(flac);
  return new LowLevelFlacEncoder(flac);
}

export async function createFlacDecoder(flac: FlacModule): Promise<FlacDecoder> {
  await waitForReady(flac);
  return new LowLevelFlacDecoder(flac);
}

async function waitForReady(flac: FlacModule): Promise<void> {
  if (flac.isReady()) return;
  await new Promise<void>((resolve) => {
    const ready = () => {
      flac.off("ready", ready);
      resolve();
    };
    flac.on("ready", ready);
    if (flac.isReady()) ready();
  });
}

class LowLevelFlacEncoder implements FlacEncoder {
  private readonly flac: FlacModule;
  readonly init: FlacInitBlock;

  private id = 0;
  private closed = false;
  private finished = false;
  private initComplete = false;
  private failure: Error | undefined;
  private callbackError: Error | undefined;
  private output: FlacAudioBlock[] | undefined;
  private initParts: Uint8Array[] = [];
  private submittedSamples = 0n;
  private emittedSamples = 0n;
  private currentFrame = 0;

  constructor(flac: FlacModule) {
    this.flac = flac;
    this.id = flac.create_libflac_encoder(
      FLAC_SAMPLE_RATE,
      FLAC_CHANNELS,
      FLAC_BITS_PER_SAMPLE,
      FLAC_COMPRESSION_LEVEL,
      0,
      false,
      FLAC_BLOCK_SIZE,
    );
    if (this.id === 0) throw new Error("libFLAC encoder creation failed");

    try {
      const status = flac.init_encoder_stream(this.id, this.onWrite);
      this.throwCallbackError();
      if (status !== 0) throw new Error(`libFLAC encoder initialization failed: ${status}`);
      const payload = concatBytes(this.initParts);
      validateNativeFlacInit(payload);
      this.init = { type: "init", sampleIndex: 0n, sampleCount: 0, payload };
      this.initParts = [];
      this.initComplete = true;
    } catch (cause) {
      flac.FLAC__stream_encoder_delete(this.id);
      this.id = 0;
      this.closed = true;
      throw cause;
    }
  }

  get sampleIndex(): bigint {
    return this.emittedSamples;
  }

  encode(pcm: Uint8Array): FlacAudioBlock[] {
    this.assertCanProcess();
    if (pcm.byteLength % FLAC_BYTES_PER_SAMPLE_FRAME !== 0) {
      throw new RangeError("PCM byte length must be a multiple of 4 (s16le stereo)");
    }
    const sampleCount = pcm.byteLength / FLAC_BYTES_PER_SAMPLE_FRAME;
    if (this.submittedSamples + BigInt(sampleCount) > MAX_SAFE_SAMPLE_INDEX) {
      throw new RangeError("PCM sample index exceeds the safe integer range");
    }
    if (sampleCount === 0) return [];

    const samples = pcmToInt32(pcm, sampleCount);
    const output: FlacAudioBlock[] = [];
    this.output = output;
    this.callbackError = undefined;
    this.submittedSamples += BigInt(sampleCount);
    try {
      const ok = this.flac.FLAC__stream_encoder_process_interleaved(this.id, samples, sampleCount);
      this.throwCallbackError();
      if (!ok) {
        throw new Error(`libFLAC encoding failed: ${this.flac.FLAC__stream_encoder_get_state(this.id)}`);
      }
      return output;
    } catch (cause) {
      this.failure = asError(cause);
      throw this.failure;
    } finally {
      this.output = undefined;
    }
  }

  finish(): FlacAudioBlock[] {
    this.assertCanProcess();
    const output: FlacAudioBlock[] = [];
    this.output = output;
    this.callbackError = undefined;
    try {
      const ok = this.flac.FLAC__stream_encoder_finish(this.id);
      this.throwCallbackError();
      if (!ok) {
        throw new Error(`libFLAC encoder finish failed: ${this.flac.FLAC__stream_encoder_get_state(this.id)}`);
      }
      if (this.emittedSamples !== this.submittedSamples) {
        throw new Error(
          `libFLAC lost PCM samples: submitted ${this.submittedSamples}, emitted ${this.emittedSamples}`,
        );
      }
      this.finished = true;
      return output;
    } catch (cause) {
      this.failure = asError(cause);
      throw this.failure;
    } finally {
      this.output = undefined;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.output = undefined;
    this.initParts = [];
    const id = this.id;
    this.id = 0;
    if (id !== 0) this.flac.FLAC__stream_encoder_delete(id);
  }

  private assertCanProcess(): void {
    if (this.closed) throw new Error("FLAC encoder is closed");
    if (this.finished) throw new Error("FLAC encoder is already finished");
    if (this.failure) throw this.failure;
  }

  private readonly onWrite = (
    data: Uint8Array,
    numberOfBytes: number,
    samples: number,
    currentFrame: number,
  ): void | false => {
    if (this.closed) return false;
    try {
      if (!Number.isInteger(numberOfBytes) || numberOfBytes <= 0 || numberOfBytes > data.byteLength) {
        throw new Error(`Invalid libFLAC encoder byte count: ${numberOfBytes}`);
      }
      // libflacjs owns this view. Every exported payload is copied before returning.
      const payload = data.slice(0, numberOfBytes);
      if (samples === 0) {
        if (this.initComplete) throw new Error("Unexpected FLAC metadata after encoding started");
        this.initParts.push(payload);
        return;
      }
      if (!this.initComplete || !this.output) throw new Error("FLAC audio callback is not active");
      if (!Number.isInteger(samples) || samples < 1 || samples > FLAC_BLOCK_SIZE) {
        throw new Error(`Invalid libFLAC encoder sample count: ${samples}`);
      }
      if (currentFrame !== this.currentFrame) {
        throw new Error(`Unexpected libFLAC frame number: ${currentFrame}, expected ${this.currentFrame}`);
      }
      if (this.emittedSamples + BigInt(samples) > MAX_SAFE_SAMPLE_INDEX) {
        throw new RangeError("FLAC sample index exceeds the safe integer range");
      }
      this.output.push({
        type: "audio",
        sampleIndex: this.emittedSamples,
        sampleCount: samples,
        payload,
      });
      this.emittedSamples += BigInt(samples);
      this.currentFrame += 1;
    } catch (cause) {
      this.callbackError = asError(cause);
      return false;
    }
  };

  private throwCallbackError(): void {
    if (this.callbackError) throw this.callbackError;
  }
}

interface ActiveDecodeBlock {
  readonly sampleIndex: bigint;
  readonly sampleCount: number;
  readonly output: FlacPcmBlock[];
  decoded: number;
}

class LowLevelFlacDecoder implements FlacDecoder {
  private readonly flac: FlacModule;
  private id = 0;
  private closed = false;
  private finished = false;
  private initialized = false;
  private metadataSeen = false;
  private failure: Error | undefined;
  private callbackError: Error | undefined;
  private input: Uint8Array = EMPTY_BYTES;
  private inputOffset = 0;
  private activeBlock: ActiveDecodeBlock | undefined;
  private nextSampleIndex = 0n;

  constructor(flac: FlacModule) {
    this.flac = flac;
    this.id = flac.create_libflac_decoder(true);
    if (this.id === 0) throw new Error("libFLAC decoder creation failed");
    try {
      const status = flac.init_decoder_stream(
        this.id,
        this.onRead,
        this.onWrite,
        this.onError,
        this.onMetadata,
      );
      this.throwCallbackError();
      if (status !== 0) throw new Error(`libFLAC decoder initialization failed: ${status}`);
    } catch (cause) {
      flac.FLAC__stream_decoder_delete(this.id);
      this.id = 0;
      this.closed = true;
      throw cause;
    }
  }

  get sampleIndex(): bigint {
    return this.nextSampleIndex;
  }

  decode(block: FlacDecoderBlock): FlacPcmBlock[] {
    this.assertCanProcess();
    if (block.type === "init") return this.decodeInit(block);
    if (block.type === "audio") return this.decodeAudio(block);
    throw new TypeError("Unsupported FLAC block type");
  }

  finish(endSampleIndex?: bigint): void {
    this.assertCanProcess();
    if (!this.initialized) throw new Error("FLAC init block is required before finish");
    if (endSampleIndex !== undefined) {
      validateSampleIndex(endSampleIndex);
      if (endSampleIndex !== this.nextSampleIndex) {
        throw new Error(
          `FLAC end sample index ${endSampleIndex} does not match decoded ${this.nextSampleIndex}`,
        );
      }
    }
    this.callbackError = undefined;
    try {
      const ok = this.flac.FLAC__stream_decoder_finish(this.id);
      this.throwCallbackError();
      if (!ok) throw new Error("libFLAC decoder finish failed (MD5 mismatch)");
      this.finished = true;
    } catch (cause) {
      this.failure = asError(cause);
      throw this.failure;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.activeBlock = undefined;
    this.input = EMPTY_BYTES;
    const id = this.id;
    this.id = 0;
    if (id !== 0) this.flac.FLAC__stream_decoder_delete(id);
  }

  private decodeInit(block: FlacInitBlock): FlacPcmBlock[] {
    if (this.initialized) throw new Error("FLAC decoder already received init");
    if (block.sampleIndex !== 0n || block.sampleCount !== 0) {
      throw new Error("FLAC init block must have sampleIndex 0 and sampleCount 0");
    }
    validateNativeFlacInit(block.payload);
    this.input = block.payload;
    this.inputOffset = 0;
    this.callbackError = undefined;
    try {
      const ok = this.flac.FLAC__stream_decoder_process_until_end_of_metadata(this.id);
      this.throwCallbackError();
      if (!ok) {
        throw new Error(`libFLAC metadata decoding failed: ${this.flac.FLAC__stream_decoder_get_state(this.id)}`);
      }
      if (!this.metadataSeen) throw new Error("FLAC STREAMINFO was not decoded");
      if (this.inputOffset !== block.payload.byteLength) {
        throw new Error("FLAC init block was not completely consumed");
      }
      this.initialized = true;
      return [];
    } catch (cause) {
      this.failure = asError(cause);
      throw this.failure;
    } finally {
      this.input = EMPTY_BYTES;
      this.inputOffset = 0;
    }
  }

  private decodeAudio(block: FlacAudioBlock): FlacPcmBlock[] {
    if (!this.initialized) throw new Error("FLAC init block is required before audio");
    validateSampleIndex(block.sampleIndex);
    if (block.sampleIndex !== this.nextSampleIndex) {
      throw new Error(`Non-contiguous FLAC sampleIndex ${block.sampleIndex}; expected ${this.nextSampleIndex}`);
    }
    if (
      !Number.isInteger(block.sampleCount) ||
      block.sampleCount < 1 ||
      block.sampleCount > FLAC_MAX_AUDIO_BLOCK_SAMPLES ||
      block.sampleIndex + BigInt(block.sampleCount) > MAX_SAFE_SAMPLE_INDEX
    ) {
      throw new RangeError(`Invalid FLAC audio sampleCount: ${block.sampleCount}`);
    }
    if (block.payload.byteLength === 0) throw new Error("FLAC audio payload must not be empty");

    const active: ActiveDecodeBlock = {
      sampleIndex: block.sampleIndex,
      sampleCount: block.sampleCount,
      output: [],
      decoded: 0,
    };
    this.activeBlock = active;
    this.input = block.payload;
    this.inputOffset = 0;
    this.callbackError = undefined;
    let stagnantCalls = 0;
    try {
      while (active.decoded < active.sampleCount) {
        const previousDecoded = active.decoded;
        const previousOffset = this.inputOffset;
        const previousState = this.flac.FLAC__stream_decoder_get_state(this.id);
        const ok = this.flac.FLAC__stream_decoder_process_single(this.id);
        const state = this.flac.FLAC__stream_decoder_get_state(this.id);
        this.throwCallbackError();
        if (!ok) throw new Error(`libFLAC audio decoding failed: ${state}`);
        if (state >= 4) throw new Error(`Unexpected libFLAC decoder state: ${state}`);
        if (
          active.decoded === previousDecoded &&
          this.inputOffset === previousOffset &&
          state === previousState
        ) {
          stagnantCalls += 1;
          if (stagnantCalls > 4) throw new Error("libFLAC made no progress decoding a complete audio block");
        } else {
          stagnantCalls = 0;
        }
      }
      if (active.decoded !== active.sampleCount) {
        throw new Error(`FLAC block decoded ${active.decoded} samples; expected ${active.sampleCount}`);
      }
      if (this.inputOffset !== block.payload.byteLength) {
        throw new Error("FLAC audio block contains trailing or undecoded bytes");
      }
      this.nextSampleIndex += BigInt(active.sampleCount);
      return active.output;
    } catch (cause) {
      this.failure = asError(cause);
      throw this.failure;
    } finally {
      this.activeBlock = undefined;
      this.input = EMPTY_BYTES;
      this.inputOffset = 0;
    }
  }

  private assertCanProcess(): void {
    if (this.closed) throw new Error("FLAC decoder is closed");
    if (this.finished) throw new Error("FLAC decoder is already finished");
    if (this.failure) throw this.failure;
  }

  private readonly onRead = (numberOfBytes: number): FlacReadResult => {
    if (this.inputOffset < this.input.byteLength) {
      const end = Math.min(this.inputOffset + numberOfBytes, this.input.byteLength);
      const buffer = this.input.subarray(this.inputOffset, end);
      this.inputOffset = end;
      return { buffer, readDataLength: buffer.byteLength, error: false };
    }
    // Zero without error is permanent EOF in libflacjs, not temporary starvation.
    // Complete-block decoding must never request bytes beyond the advertised block.
    this.callbackError ??= new Error("libFLAC requested bytes beyond the complete input block");
    return { buffer: undefined, readDataLength: 0, error: true };
  };

  private readonly onWrite = (
    channels: Uint8Array[],
    frame: FlacFrameMetadata,
  ): void | false => {
    const active = this.activeBlock;
    if (!active) {
      this.callbackError = new Error("Unexpected decoded PCM outside an audio block");
      return false;
    }
    try {
      validateFrameFormat(frame);
      const expectedFlacSample = active.sampleIndex + BigInt(active.decoded);
      if (
        frame.numberType === "samples" &&
        (!Number.isSafeInteger(frame.number) || BigInt(frame.number) !== expectedFlacSample)
      ) {
        throw new Error(`FLAC frame sample number ${frame.number} does not match ${expectedFlacSample}`);
      }
      if (active.decoded + frame.blocksize > active.sampleCount) {
        throw new Error("FLAC audio block decodes beyond its advertised sampleCount");
      }
      const sampleIndex = Number(active.sampleIndex) + active.decoded;
      const pcm = copyInterleavedPcm(channels, frame.blocksize);
      active.output.push({ sampleIndex, sampleCount: frame.blocksize, pcm });
      active.decoded += frame.blocksize;
    } catch (cause) {
      this.callbackError = asError(cause);
      return false;
    }
  };

  private readonly onError = (code: number, description: string): void => {
    this.callbackError = new Error(`libFLAC decoder error ${code}: ${description}`);
  };

  private readonly onMetadata = (metadata: FlacStreamMetadata | undefined): void => {
    if (!metadata) return;
    if (
      metadata.sampleRate !== FLAC_SAMPLE_RATE ||
      metadata.channels !== FLAC_CHANNELS ||
      metadata.bitsPerSample !== FLAC_BITS_PER_SAMPLE
    ) {
      this.callbackError = new Error("FLAC STREAMINFO is not 48 kHz / signed 16-bit / stereo");
      return;
    }
    this.metadataSeen = true;
  };

  private throwCallbackError(): void {
    if (this.callbackError) throw this.callbackError;
  }
}

function pcmToInt32(pcm: Uint8Array, sampleCount: number): Int32Array {
  const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  const samples = new Int32Array(sampleCount * FLAC_CHANNELS);
  for (let index = 0; index < samples.length; index += 1) {
    samples[index] = view.getInt16(index * 2, true);
  }
  return samples;
}

function copyInterleavedPcm(channels: Uint8Array[], sampleCount: number): Uint8Array {
  if (channels.length !== FLAC_CHANNELS) {
    throw new Error(`Expected 2 decoded channels, received ${channels.length}`);
  }
  const left = channels[0]!;
  const right = channels[1]!;
  const channelBytes = sampleCount * 2;
  if (left.byteLength !== channelBytes || right.byteLength !== channelBytes) {
    throw new Error("Decoded channel byte length does not match FLAC frame blocksize");
  }
  const pcm = new Uint8Array(sampleCount * FLAC_BYTES_PER_SAMPLE_FRAME);
  for (let sample = 0; sample < sampleCount; sample += 1) {
    const source = sample * 2;
    const target = sample * 4;
    pcm[target] = left[source]!;
    pcm[target + 1] = left[source + 1]!;
    pcm[target + 2] = right[source]!;
    pcm[target + 3] = right[source + 1]!;
  }
  return pcm;
}

function validateFrameFormat(frame: FlacFrameMetadata): void {
  if (
    frame.sampleRate !== FLAC_SAMPLE_RATE ||
    frame.channels !== FLAC_CHANNELS ||
    frame.bitsPerSample !== FLAC_BITS_PER_SAMPLE
  ) {
    throw new Error("Decoded FLAC frame is not 48 kHz / signed 16-bit / stereo");
  }
  if (!Number.isInteger(frame.blocksize) || frame.blocksize < 1 || frame.blocksize > FLAC_MAX_FRAME_BLOCK_SIZE) {
    throw new Error(`Invalid decoded FLAC blocksize: ${frame.blocksize}`);
  }
}

function validateSampleIndex(sampleIndex: bigint): void {
  if (
    typeof sampleIndex !== "bigint" ||
    sampleIndex < 0n ||
    sampleIndex > MAX_SAFE_SAMPLE_INDEX
  ) {
    throw new RangeError(`Invalid FLAC sampleIndex: ${sampleIndex}`);
  }
}

function validateNativeFlacInit(payload: Uint8Array): void {
  if (
    payload.byteLength < 42 ||
    payload[0] !== 0x66 ||
    payload[1] !== 0x4c ||
    payload[2] !== 0x61 ||
    payload[3] !== 0x43
  ) {
    throw new Error("FLAC init payload must start with native fLaC and STREAMINFO");
  }

  let offset = 4;
  let blockIndex = 0;
  let isLast = false;
  while (!isLast) {
    if (offset + 4 > payload.byteLength) throw new Error("Truncated FLAC metadata header");
    const header = payload[offset]!;
    const type = header & 0x7f;
    const length = (payload[offset + 1]! << 16) | (payload[offset + 2]! << 8) | payload[offset + 3]!;
    const dataOffset = offset + 4;
    const end = dataOffset + length;
    if (end > payload.byteLength) throw new Error("Truncated FLAC metadata block");
    if (blockIndex === 0) {
      if (type !== 0 || length !== 34) throw new Error("First FLAC metadata block must be STREAMINFO");
      validateStreamInfo(payload, dataOffset);
    } else if (type === 0) {
      throw new Error("FLAC contains a duplicate STREAMINFO block");
    }
    offset = end;
    blockIndex += 1;
    isLast = (header & 0x80) !== 0;
  }
  if (offset !== payload.byteLength) throw new Error("FLAC init payload has trailing bytes");
}

function validateStreamInfo(payload: Uint8Array, offset: number): void {
  const packed = offset + 10;
  const sampleRate = (payload[packed]! << 12) | (payload[packed + 1]! << 4) | (payload[packed + 2]! >> 4);
  const channels = ((payload[packed + 2]! & 0x0e) >> 1) + 1;
  const bitsPerSample = (((payload[packed + 2]! & 1) << 4) | (payload[packed + 3]! >> 4)) + 1;
  if (
    sampleRate !== FLAC_SAMPLE_RATE ||
    channels !== FLAC_CHANNELS ||
    bitsPerSample !== FLAC_BITS_PER_SAMPLE
  ) {
    throw new Error("FLAC STREAMINFO must specify 48000 Hz, 2 channels, and 16 bits per sample");
  }
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  let length = 0;
  for (const part of parts) length += part.byteLength;
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.byteLength;
  }
  return bytes;
}
