import { expect, test } from "vitest";
import {
  createFlacDecoder,
  createFlacEncoder,
  FLAC_BLOCK_SIZE,
} from "./flac-codec.ts";
import type {
  FlacAudioBlock,
  FlacDecoder,
  FlacPcmBlock,
} from "./flac-codec.ts";
import {
  createNodeFlacDecoder,
  createNodeFlacEncoder,
  loadNodeFlac,
} from "./flac-node.ts";

type PcmPattern = "silence" | "sine" | "random";

const SAMPLE_SIZES = [1, 4095, 4096, 4097, 10_000];
const INPUT_CHUNKS = [1, 37, 960, 5000, 211, 4096, 1537];

for (const pattern of ["silence", "sine", "random"] as const) {
  for (const sampleCount of SAMPLE_SIZES) {
    test(`round trips ${pattern} PCM exactly at ${sampleCount} samples`, async () => {
      await roundTrip(makePcm(pattern, sampleCount));
    });
  }
}

test("loads release WASM and emits fixed-format native FLAC with unknown total samples", async () => {
  const flac = await loadNodeFlac();
  expect(flac.variant).toBe("release.wasm");
  const encoder = await createNodeFlacEncoder();
  let decoder: FlacDecoder | undefined;
  try {
    decoder = await createNodeFlacDecoder();
    const init = encoder.init.payload;
    expect(Array.from(init.subarray(0, 4))).toEqual([0x66, 0x4c, 0x61, 0x43]);
    expect(encoder.init.sampleIndex).toBe(0n);
    expect(encoder.init.sampleCount).toBe(0);
    expect(readUint16BE(init, 8)).toBe(FLAC_BLOCK_SIZE);
    expect(readUint16BE(init, 10)).toBe(FLAC_BLOCK_SIZE);
    const packed = 18;
    const sampleRate = (init[packed]! << 12) | (init[packed + 1]! << 4) | (init[packed + 2]! >> 4);
    const channels = ((init[packed + 2]! & 0x0e) >> 1) + 1;
    const bits = (((init[packed + 2]! & 1) << 4) | (init[packed + 3]! >> 4)) + 1;
    const totalSamples =
      (init[packed + 3]! & 0x0f) * 2 ** 32 +
      init[packed + 4]! * 2 ** 24 +
      init[packed + 5]! * 2 ** 16 +
      init[packed + 6]! * 2 ** 8 +
      init[packed + 7]!;
    expect({ sampleRate, channels, bits, totalSamples }).toEqual({
      sampleRate: 48_000,
      channels: 2,
      bits: 16,
      totalSamples: 0,
    });

    expect(encoder.encode(new Uint8Array())).toEqual([]);
    expect(() => encoder.encode(new Uint8Array(3))).toThrow(/multiple of 4/);
    expect(encoder.finish()).toEqual([]);
    expect(decoder.decode(encoder.init)).toEqual([]);
    expect(decoder.finish.bind(decoder, 0n)).not.toThrow();
  } finally {
    decoder?.close();
    encoder.close();
  }
});

test("rejects a non-contiguous input index without losing the valid next block", async () => {
  const encoder = await createNodeFlacEncoder();
  let decoder: FlacDecoder | undefined;
  try {
    const activeDecoder = await createNodeFlacDecoder();
    decoder = activeDecoder;
    const pcm = makePcm("sine", FLAC_BLOCK_SIZE);
    const blocks = [...encoder.encode(pcm), ...encoder.finish()];
    expect(blocks).toHaveLength(1);
    const block = blocks[0]!;
    expect(activeDecoder.decode(encoder.init)).toEqual([]);
    expect(() => activeDecoder.decode({ ...block, sampleIndex: 1n })).toThrow(/Non-contiguous/);
    const decoded = activeDecoder.decode(block);
    expect(decoded).toHaveLength(1);
    expect(decoded[0]!.sampleIndex).toBe(0);
    expect(decoded[0]!.sampleCount).toBe(FLAC_BLOCK_SIZE);
    expect(decoded[0]!.pcm).toEqual(pcm);
    activeDecoder.finish(BigInt(FLAC_BLOCK_SIZE));
  } finally {
    decoder?.close();
    encoder.close();
  }
});

test("rejects a truncated complete audio block and still releases native resources", async () => {
  const encoder = await createNodeFlacEncoder();
  let decoder: FlacDecoder | undefined;
  try {
    const activeDecoder = await createNodeFlacDecoder();
    decoder = activeDecoder;
    const pcm = makePcm("random", FLAC_BLOCK_SIZE);
    const block = [...encoder.encode(pcm), ...encoder.finish()][0]!;
    activeDecoder.decode(encoder.init);
    expect(() =>
      activeDecoder.decode({ ...block, payload: block.payload.slice(0, -1) }),
    ).toThrow();
    expect(() => activeDecoder.decode(block)).toThrow();
  } finally {
    decoder?.close();
    decoder?.close();
    encoder.close();
    encoder.close();
  }
});

test("decodes one audio block containing a sequence of complete FLAC frames", async () => {
  const encoder = await createNodeFlacEncoder();
  let decoder: FlacDecoder | undefined;
  try {
    const activeDecoder = await createNodeFlacDecoder();
    decoder = activeDecoder;
    const sampleCount = FLAC_BLOCK_SIZE * 2 + 17;
    const pcm = makePcm("random", sampleCount);
    const frames = [...encoder.encode(pcm), ...encoder.finish()];
    expect(frames).toHaveLength(3);
    const combined: FlacAudioBlock = {
      type: "audio",
      sampleIndex: 0n,
      sampleCount,
      payload: concat(frames.map((frame) => frame.payload)),
    };
    activeDecoder.decode(encoder.init);
    const decoded = activeDecoder.decode(combined);
    expect(decoded.reduce((sum, frame) => sum + frame.sampleCount, 0)).toBe(sampleCount);
    expect(concat(decoded.map((frame) => frame.pcm))).toEqual(pcm);
    activeDecoder.finish(BigInt(sampleCount));
  } finally {
    decoder?.close();
    encoder.close();
  }
});

test("deletes each native coder exactly once when close is idempotent", async () => {
  const flac = await loadNodeFlac();
  let created = 0;
  let destroyed = 0;
  const onCreated = () => {
    created += 1;
  };
  const onDestroyed = () => {
    destroyed += 1;
  };
  flac.on("created", onCreated);
  flac.on("destroyed", onDestroyed);
  const encoder = await createFlacEncoder(flac);
  let decoder: FlacDecoder | undefined;
  try {
    decoder = await createFlacDecoder(flac);
  } finally {
    decoder?.close();
    decoder?.close();
    encoder.close();
    encoder.close();
    flac.off("created", onCreated);
    flac.off("destroyed", onDestroyed);
  }
  expect(created).toBe(2);
  expect(destroyed).toBe(2);
  expect(() => encoder.encode(new Uint8Array())).toThrow(/closed/);
});

async function roundTrip(pcm: Uint8Array): Promise<void> {
  const sampleCount = pcm.byteLength / 4;
  const encoder = await createNodeFlacEncoder();
  let decoder: FlacDecoder | undefined;
  try {
    const activeDecoder = await createNodeFlacDecoder();
    decoder = activeDecoder;
    const audio: FlacAudioBlock[] = [];
    const decoded: FlacPcmBlock[] = [];
    let nextEncodedIndex = 0n;
    let nextDecodedIndex = 0;
    let encodedBeforeFinish = 0;

    expect(activeDecoder.decode(encoder.init)).toEqual([]);
    const consume = (blocks: FlacAudioBlock[], beforeFinish: boolean): void => {
      for (const block of blocks) {
        expect(block.type).toBe("audio");
        expect(block.sampleIndex).toBe(nextEncodedIndex);
        expect(block.sampleCount).toBeGreaterThan(0);
        expect(block.sampleCount).toBeLessThanOrEqual(FLAC_BLOCK_SIZE);
        expect(block.payload.byteLength).toBeGreaterThan(0);
        nextEncodedIndex += BigInt(block.sampleCount);
        audio.push(block);
        if (beforeFinish) encodedBeforeFinish = Number(nextEncodedIndex);

        const pcmBlocks = activeDecoder.decode(block);
        expect(pcmBlocks.length).toBeGreaterThan(0);
        for (const pcmBlock of pcmBlocks) {
          expect(pcmBlock.sampleIndex).toBe(nextDecodedIndex);
          expect(pcmBlock.sampleCount).toBeGreaterThan(0);
          expect(pcmBlock.pcm.byteLength).toBe(pcmBlock.sampleCount * 4);
          nextDecodedIndex += pcmBlock.sampleCount;
          decoded.push(pcmBlock);
        }
      }
    };

    let inputOffset = 0;
    let inputIndex = 0;
    while (inputOffset < sampleCount) {
      const inputSamples = Math.min(
        INPUT_CHUNKS[inputIndex % INPUT_CHUNKS.length]!,
        sampleCount - inputOffset,
      );
      const start = inputOffset * 4;
      const end = (inputOffset + inputSamples) * 4;
      // Exercise both plain Uint8Array and its Node Buffer subclass.
      const input = inputIndex % 3 === 2 ? Buffer.from(pcm.subarray(start, end)) : pcm.subarray(start, end);
      consume(encoder.encode(input), true);
      inputOffset += inputSamples;
      inputIndex += 1;
    }

    const tail = encoder.finish();
    const tailSamples = tail.reduce((sum, block) => sum + block.sampleCount, 0);
    const remainder = sampleCount % FLAC_BLOCK_SIZE;
    // libFLAC holds the last block until finish(), even when it is exactly full.
    const finalBlockSamples = remainder === 0 ? FLAC_BLOCK_SIZE : remainder;
    expect(encodedBeforeFinish).toBe(sampleCount - finalBlockSamples);
    expect(tailSamples).toBe(finalBlockSamples);
    consume(tail, false);

    expect(nextEncodedIndex).toBe(BigInt(sampleCount));
    expect(nextDecodedIndex).toBe(sampleCount);
    expect(encoder.sampleIndex).toBe(BigInt(sampleCount));
    expect(activeDecoder.sampleIndex).toBe(BigInt(sampleCount));
    expect(audio).toHaveLength(Math.ceil(sampleCount / FLAC_BLOCK_SIZE));
    expect(audio.at(-1)?.sampleCount).toBe(finalBlockSamples);

    const decodedBytes = concat(decoded.map((block) => block.pcm));
    expect(decodedBytes.byteLength).toBe(pcm.byteLength);
    expect(decodedBytes).toEqual(pcm);
    activeDecoder.finish(BigInt(sampleCount));
  } finally {
    decoder?.close();
    encoder.close();
  }
}

function makePcm(pattern: PcmPattern, sampleCount: number): Uint8Array {
  const pcm = new Uint8Array(sampleCount * 4);
  const view = new DataView(pcm.buffer);
  let randomState = 0x6d2b79f5;
  const randomSample = (): number => {
    randomState ^= randomState << 13;
    randomState ^= randomState >>> 17;
    randomState ^= randomState << 5;
    const value = (randomState >>> 16) & 0xffff;
    return value >= 0x8000 ? value - 0x1_0000 : value;
  };

  for (let index = 0; index < sampleCount; index += 1) {
    let left = 0;
    let right = 0;
    if (pattern === "sine") {
      left = Math.round(Math.sin(index * 0.037) * 12_000);
      right = Math.round(Math.cos(index * 0.041) * 9_000);
    } else if (pattern === "random") {
      left = randomSample();
      right = randomSample();
    }
    if (index === 0 && pattern !== "silence") {
      left = -32_768;
      right = 32_767;
    }
    view.setInt16(index * 4, left, true);
    view.setInt16(index * 4 + 2, right, true);
  }
  return pcm;
}

function readUint16BE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset]! << 8) | bytes[offset + 1]!;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const result = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.byteLength;
  }
  return result;
}
