import { describe, expect, test } from "vitest";
import OpusScript from "../../vendor/opusscript/index.js";
import {
  FRAME_BYTES,
  FRAME_CHANNELS,
  FRAME_SAMPLES,
  OPUS_BITRATE,
  SAMPLE_RATE,
} from "./constants.ts";
import { createOpusCodec, opusPacketFrameMs } from "./opus.ts";

const BACKENDS = [
  ["WASM", true],
  ["JS fallback", false],
] as const;

function pcmFrame(frame: number): Buffer {
  const pcm = Buffer.alloc(FRAME_BYTES);
  for (let i = 0; i < FRAME_SAMPLES; i++) {
    const value = Math.round(Math.sin((i + frame * FRAME_SAMPLES) / 8) * 12000);
    pcm.writeInt16LE(value, i * 4);
    pcm.writeInt16LE(value, i * 4 + 2);
  }
  return pcm;
}

function configureEncoder(codec: OpusScript): void {
  codec.encoderCTL(4002, OPUS_BITRATE);
  codec.encoderCTL(4010, 10);
  codec.encoderCTL(4024, 3002);
  codec.encoderCTL(4022, FRAME_CHANNELS);
  codec.encoderCTL(4008, 1105);
  codec.encoderCTL(4020, 1);
  codec.encoderCTL(4036, 16);
  codec.encoderCTL(4012, 1);
  codec.encoderCTL(4014, 10);
}

function openEncoder(wasm: boolean): OpusScript {
  const codec = new OpusScript(SAMPLE_RATE, FRAME_CHANNELS, OpusScript.Application.AUDIO, { wasm });
  configureEncoder(codec);
  return codec;
}

function openDecoder(wasm: boolean): OpusScript {
  return new OpusScript(SAMPLE_RATE, FRAME_CHANNELS, OpusScript.Application.AUDIO, { wasm });
}

function encodeFrames(codec: OpusScript, count: number): Buffer[] {
  return Array.from({ length: count }, (_, frame) => codec.encode(pcmFrame(frame), FRAME_SAMPLES));
}

function meanSquaredError(a: Buffer, b: Buffer): number {
  let total = 0;
  for (let i = 0; i < a.length; i += 2) {
    const difference = a.readInt16LE(i) - b.readInt16LE(i);
    total += difference * difference;
  }
  return total / (a.length / 2);
}

test("locks 48 kHz stereo at 128 kb/s", () => {
  expect(SAMPLE_RATE).toBe(48000);
  expect(FRAME_CHANNELS).toBe(2);
  expect(OPUS_BITRATE).toBe(128_000);
  expect(FRAME_SAMPLES).toBe(960);
  expect(FRAME_BYTES).toBe(3840);
});

test("encodes 48 kHz stereo at 128 kb/s", async () => {
  const codec = await createOpusCodec();
  try {
    let total = 0;
    for (let frame = 0; frame < 5; frame++) {
      const packet = codec.encode(pcmFrame(0));
      const decoded = codec.decode(packet);
      expect(decoded.length).toBe(FRAME_BYTES);
      total += packet.length;
    }
    const average = total / 5;
    const target = (OPUS_BITRATE / 8) * (FRAME_SAMPLES / SAMPLE_RATE);
    expect(average).toBeGreaterThan(target * 0.5);
    expect(average).toBeLessThan(target * 1.6);
  } finally {
    codec.delete();
  }
});

test("encodes and decodes exact PCM and TOC durations for 5, 10 and 20 ms", async () => {
  for (const frameSamples of [240, 480, 960]) {
    const codec = await createOpusCodec({ frameSamples, fec: frameSamples !== 240 });
    try {
      const packet = codec.encode(Buffer.alloc(frameSamples * 4, 1));
      expect(opusPacketFrameMs(packet)).toBe(frameSamples / 48);
      expect(codec.decode(packet).length).toBe(frameSamples * 4);
      if (frameSamples === 240) {
        expect(codec.hasFec?.(packet)).toBe(false);
      }
    } finally {
      codec.delete();
    }
  }
  expect(opusPacketFrameMs(Buffer.from([1]))).toBeUndefined();
});

for (const [name, wasm] of BACKENDS) {
  describe(`vendor OpusScript ${name}`, () => {
    test("keeps normal decode compatible and returns exact-size stereo PLC", () => {
      const encoder = openEncoder(wasm);
      const defaultDecoder = openDecoder(wasm);
      const sizedDecoder = openDecoder(wasm);
      const lossDecoder = openDecoder(wasm);
      try {
        const packet = encodeFrames(encoder, 1)[0]!;
        const defaultPcm = defaultDecoder.decode(packet);
        const sizedPcm = sizedDecoder.decode(packet, FRAME_SAMPLES);
        expect(defaultPcm.length).toBe(FRAME_BYTES);
        expect(sizedPcm).toEqual(defaultPcm);
        expect(lossDecoder.decodeLoss(FRAME_SAMPLES).length).toBe(FRAME_BYTES);
      } finally {
        encoder.delete();
        defaultDecoder.delete();
        sizedDecoder.delete();
        lossDecoder.delete();
      }
    });

    test("decodes real LBRR for the previous frame before the current frame", () => {
      const encoder = openEncoder(wasm);
      const reference = openDecoder(wasm);
      const recovery = openDecoder(wasm);
      const loss = openDecoder(wasm);
      try {
        const packets = encodeFrames(encoder, 2);
        const previousPacket = packets[0]!;
        const currentPacket = packets[1]!;
        expect(encoder.hasFec(previousPacket)).toBe(false);
        expect(recovery.hasFec(currentPacket)).toBe(true);

        const referencePrevious = reference.decode(previousPacket, FRAME_SAMPLES);
        const referenceCurrent = reference.decode(currentPacket, FRAME_SAMPLES);
        const concealed = loss.decodeLoss(FRAME_SAMPLES);
        const recoveredPrevious = recovery.decodeFec(currentPacket, FRAME_SAMPLES);
        const decodedCurrent = recovery.decode(currentPacket, FRAME_SAMPLES);

        expect(recoveredPrevious.length).toBe(FRAME_BYTES);
        expect(decodedCurrent.length).toBe(FRAME_BYTES);
        expect(recoveredPrevious.equals(concealed)).toBe(false);
        expect(meanSquaredError(recoveredPrevious, referencePrevious)).toBeLessThan(
          meanSquaredError(recoveredPrevious, referenceCurrent),
        );
      } finally {
        encoder.delete();
        reference.delete();
        recovery.delete();
        loss.delete();
      }
    });

    test("rejects bad frame sizes and empty or oversized packets", () => {
      const codec = openEncoder(wasm);
      try {
        const packet = encodeFrames(codec, 1)[0]!;
        for (const frameSize of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 961, 5761]) {
          expect(() => codec.decodeLoss(frameSize)).toThrow(RangeError);
          expect(() => codec.decodeFec(packet, frameSize)).toThrow(RangeError);
        }
        expect(() => codec.decode(packet, 0)).toThrow(RangeError);
        expect(() => codec.decode(Buffer.alloc(0))).toThrow(RangeError);
        expect(() => codec.decodeFec(Buffer.alloc(0), FRAME_SAMPLES)).toThrow(RangeError);
        expect(() => codec.hasFec(Buffer.alloc(0))).toThrow(RangeError);
        expect(() => codec.decode(Buffer.alloc(OpusScript.MAX_PACKET_SIZE + 1))).toThrow(RangeError);
        expect(() => codec.hasFec(Buffer.alloc(OpusScript.MAX_PACKET_SIZE + 1))).toThrow(RangeError);
      } finally {
        codec.delete();
      }
    });
  });
}
