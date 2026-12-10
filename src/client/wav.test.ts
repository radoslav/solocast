import { expect, test } from "vitest";
import { FRAME_BYTES } from "../shared/constants.ts";
import { createLivePcmSource, openPcmSource, type PcmSource } from "./wav.ts";
import { controlledPcmSource } from "../test/pcm.ts";
import { flush } from "../test/fixtures.ts";

function captureFrame(index: number): Buffer {
  const frame = Buffer.alloc(FRAME_BYTES);
  frame.writeUInt32LE(index, 0);
  return frame;
}

function fixtureBytes(byteLength: number): Buffer {
  const bytes = Buffer.alloc(byteLength);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = (index * 31 + 7) & 0xff;
  }
  return bytes;
}

function openFixture(byteLength: number): PcmSource {
  const script = `
    const bytes = Buffer.alloc(${byteLength});
    for (let index = 0; index < bytes.length; index += 1) {
      bytes[index] = (index * 31 + 7) & 0xff;
    }
    process.stdout.write(bytes);
  `;
  return openPcmSource([process.execPath, "-e", script], "PCM fixture");
}

test("returns every full frame and no padded tail at exact EOF", async () => {
  const bytes = fixtureBytes(FRAME_BYTES * 2);
  const source = openFixture(bytes.length);
  try {
    expect(await source.nextFrame()).toEqual(bytes.subarray(0, FRAME_BYTES));
    expect(await source.nextFrame()).toEqual(bytes.subarray(FRAME_BYTES));
    expect(await source.nextFrame()).toBeNull();
  } finally {
    source.stop();
  }
});

test("returns a short sample-aligned EOF tail without padding", async () => {
  const tailBytes = 3 * 4;
  const bytes = fixtureBytes(FRAME_BYTES + tailBytes);
  const source = openFixture(bytes.length);
  try {
    expect(await source.nextFrame()).toEqual(bytes.subarray(0, FRAME_BYTES));
    const tail = await source.nextFrame();
    expect(tail).toHaveLength(tailBytes);
    expect(tail).toEqual(bytes.subarray(FRAME_BYTES));
    expect(await source.nextFrame()).toBeNull();
  } finally {
    source.stop();
  }
});

for (let remainder = 1; remainder <= 3; remainder += 1) {
  test(`rejects an EOF tail with ${remainder} byte${remainder === 1 ? "" : "s"} modulo a stereo sample frame`, async () => {
    const bytes = fixtureBytes(FRAME_BYTES + remainder);
    const source = openFixture(bytes.length);
    try {
      expect(await source.nextFrame()).toEqual(bytes.subarray(0, FRAME_BYTES));
      const invalidTail = source.nextFrame();
      await expect(invalidTail).rejects.toThrow(RangeError);
      await expect(invalidTail).rejects.toThrow(/multiple of 4/);
    } finally {
      source.stop();
    }
  });
}

test("bounds live capture and exposes overflow and resync drops exactly once", async () => {
  const raw = controlledPcmSource();
  const source = createLivePcmSource(raw.source, 3);
  try {
    for (let index = 0; index < 5; index += 1) {
      await raw.emit(captureFrame(index));
    }
    expect(source.realtime).toBe(true);
    expect(source.takeDroppedFrames?.()).toBe(2);
    expect(await source.nextFrame()).toEqual(captureFrame(4));
    expect(source.takeDroppedFrames?.()).toBe(2);
    expect(source.takeDroppedFrames?.()).toBe(0);
    await raw.end();
    expect(await source.nextFrame()).toBeNull();
  } finally {
    source.stop();
  }
});

test("resyncs startup backlog to the newest frame without bursting the queue", async () => {
  const raw = controlledPcmSource();
  const source = createLivePcmSource(raw.source);
  try {
    for (let index = 0; index < 13; index += 1) {
      await raw.emit(captureFrame(index));
    }
    expect(await source.nextFrame()).toEqual(captureFrame(12));
    expect(source.takeDroppedFrames?.()).toBe(12);

    let secondSettled = false;
    const second = source.nextFrame().then((frame) => {
      secondSettled = true;
      return frame;
    });
    await flush();
    expect(secondSettled).toBe(false);
    await raw.emit(captureFrame(13));
    expect(await second).toEqual(captureFrame(13));
    expect(source.takeDroppedFrames?.()).toBe(0);
    await raw.end();
    expect(await source.nextFrame()).toBeNull();
  } finally {
    source.stop();
  }
});

test("propagates a live background read error without an unhandled rejection", async () => {
  const raw = controlledPcmSource();
  const source = createLivePcmSource(raw.source);
  const failure = new Error("capture failed");
  try {
    const waiting = source.nextFrame();
    const observed = waiting.then(() => null, (error: unknown) => error);
    await raw.fail(failure);
    expect(await observed).toBe(failure);
    expect(await source.nextFrame().then(() => null, (error: unknown) => error)).toBe(failure);
  } finally {
    source.stop();
  }
});

test("stop releases a pending live reader and stops capture", async () => {
  const raw = controlledPcmSource();
  const source = createLivePcmSource(raw.source);
  const waiting = source.nextFrame();
  source.stop();
  expect(await waiting).toBeNull();
  expect(raw.stopped).toBe(true);
  await flush();
  expect(await source.nextFrame()).toBeNull();
});
