import { FRAME_CHANNELS, FRAME_SAMPLES, OPUS_BITRATE, SAMPLE_RATE, type OpusFrameSize } from "./constants.ts";

const OPUS_SET_BITRATE = 4002;
const OPUS_SET_BANDWIDTH = 4008;
const OPUS_SET_COMPLEXITY = 4010;
const OPUS_SET_INBAND_FEC = 4012;
const OPUS_SET_PACKET_LOSS_PERC = 4014;
const OPUS_SET_VBR_CONSTRAINT = 4020;
const OPUS_SET_FORCE_CHANNELS = 4022;
const OPUS_SET_SIGNAL = 4024;
const OPUS_SET_LSB_DEPTH = 4036;
const OPUS_BANDWIDTH_FULLBAND = 1105;
const OPUS_SIGNAL_MUSIC = 3002;

type OpusInstance = {
  encode(buffer: Buffer, frameSize: number): Buffer;
  decode(buffer: Buffer, frameSize?: number): Buffer;
  decodeFec?(buffer: Buffer, frameSize: number): Buffer;
  decodeLoss?(frameSize: number): Buffer;
  hasFec?(buffer: Buffer): boolean;
  encoderCTL(ctl: number, arg: number): void;
  delete(): void;
};

type OpusConstructor = {
  new (
    samplingRate: typeof SAMPLE_RATE,
    channels?: number,
    application?: number,
    options?: { wasm?: boolean },
  ): OpusInstance;
  Application: { AUDIO: number };
};

export type OpusCodec = {
  encode(pcm: Buffer): Buffer;
  decode(packet: Buffer, frameSize?: number): Buffer;
  decodeFec?(packet: Buffer, frameSize?: number): Buffer;
  decodeLoss?(frameSize?: number): Buffer;
  hasFec?(packet: Buffer): boolean;
  delete(): void;
};

export function opusPacketFrameMs(payload: Uint8Array): OpusFrameSize | undefined {
  const toc = payload[0];
  if (toc === undefined || (toc & 3) !== 0) {
    return undefined;
  }
  const config = toc >>> 3;
  if (config < 12) {
    const duration = config % 4;
    return duration === 0 ? 10 : duration === 1 ? 20 : undefined;
  }
  if (config < 16) {
    return config % 2 === 0 ? 10 : 20;
  }
  const duration = (config - 16) % 4;
  return duration === 1 ? 5 : duration === 2 ? 10 : duration === 3 ? 20 : undefined;
}

let ctorPromise: Promise<OpusConstructor> | null = null;

export async function createOpusCodec(options: { frameSamples?: number; fec?: boolean } = {}): Promise<OpusCodec> {
  const frameSamples = options.frameSamples ?? FRAME_SAMPLES;
  const fec = options.fec ?? true;
  const Ctor = await loadCtor();
  let wasm = true;
  try {
    const probe = open(Ctor, true, fec);
    try {
      probe.encode(Buffer.alloc(frameSamples * 4), frameSamples);
    } finally {
      probe.delete();
    }
  } catch {
    wasm = false;
  }
  const raw = open(Ctor, wasm, fec);
  const codec: OpusCodec = {
    encode(pcm) {
      return Buffer.from(raw.encode(pcm, frameSamples));
    },
    decode(packet, frameSize) {
      return Buffer.from(frameSize === undefined ? raw.decode(packet, frameSamples) : raw.decode(packet, frameSize));
    },
    delete() {
      raw.delete();
    },
  };
  if (typeof raw.decodeFec === "function") {
    codec.decodeFec = (packet, frameSize = frameSamples) =>
      Buffer.from(raw.decodeFec!(packet, frameSize));
  }
  if (typeof raw.decodeLoss === "function") {
    codec.decodeLoss = (frameSize = frameSamples) => Buffer.from(raw.decodeLoss!(frameSize));
  }
  if (typeof raw.hasFec === "function") {
    codec.hasFec = (packet) => raw.hasFec!(packet);
  }
  return codec;
}

function open(Ctor: OpusConstructor, wasm: boolean, fec: boolean): OpusInstance {
  const codec = new Ctor(SAMPLE_RATE, FRAME_CHANNELS, Ctor.Application.AUDIO, { wasm });
  codec.encoderCTL(OPUS_SET_BITRATE, OPUS_BITRATE);
  codec.encoderCTL(OPUS_SET_COMPLEXITY, 10);
  codec.encoderCTL(OPUS_SET_SIGNAL, OPUS_SIGNAL_MUSIC);
  codec.encoderCTL(OPUS_SET_FORCE_CHANNELS, FRAME_CHANNELS);
  codec.encoderCTL(OPUS_SET_BANDWIDTH, OPUS_BANDWIDTH_FULLBAND);
  codec.encoderCTL(OPUS_SET_VBR_CONSTRAINT, 1);
  codec.encoderCTL(OPUS_SET_LSB_DEPTH, 16);
  setEncoderCtlIfSupported(codec, OPUS_SET_INBAND_FEC, fec ? 1 : 0);
  setEncoderCtlIfSupported(codec, OPUS_SET_PACKET_LOSS_PERC, 10);
  return codec;
}

function setEncoderCtlIfSupported(codec: OpusInstance, ctl: number, arg: number): void {
  try {
    codec.encoderCTL(ctl, arg);
  } catch {
    // Older Opus builds may not implement these optional encoder controls.
  }
}

function loadCtor(): Promise<OpusConstructor> {
  ctorPromise ??= import("opusscript").then((mod) => {
    const wrapped = mod as { default?: OpusConstructor };
    const ctor = wrapped.default ?? (mod as unknown as OpusConstructor);
    if (typeof ctor !== "function" || typeof ctor.Application?.AUDIO !== "number") {
      throw new Error("opusscript import failed");
    }
    return ctor;
  });
  return ctorPromise;
}
