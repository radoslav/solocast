import { expect, test } from "vitest";
import { FRAME_BYTES, FRAME_MS, FRAME_SAMPLES } from "../shared/constants.ts";
import { LatencyTelemetry } from "../shared/latency.ts";
import type { ClientMedia } from "./media.ts";
import { runPcmSendLoop } from "./pcm-pacer.ts";
import { createLivePcmSource, type PcmSource } from "./wav.ts";
import { controlledPcmSource } from "../test/pcm.ts";
import { deferred, flush } from "../test/fixtures.ts";

function captureFrame(index: number): Buffer {
  const frame = Buffer.alloc(FRAME_BYTES);
  frame.writeUInt32LE(index, 0);
  return frame;
}

function arraySource(frames: readonly Buffer[], options: { realtime?: boolean; drops?: number[] } = {}): PcmSource {
  let index = 0;
  const drops = options.drops ?? [];
  return {
    ...(options.realtime ? { realtime: true } : {}),
    async nextFrame() {
      return frames[index++] ?? null;
    },
    takeDroppedFrames() {
      return drops.shift() ?? 0;
    },
    stop() {},
  };
}

function memoryMedia(options: {
  codec?: "opus" | "flac";
  onSend?: (frame: Buffer) => void | Promise<void>;
  onSkip?: (count: number) => void;
} = {}) {
  const sent: Buffer[] = [];
  const skipped: number[] = [];
  const media = {
    codec: options.codec ?? "opus",
    async sendPcm(frame: Buffer) {
      sent.push(Buffer.from(frame));
      await options.onSend?.(frame);
    },
    skipDroppedFrames(count: number) {
      skipped.push(count);
      options.onSkip?.(count);
    },
    lastRtp: () => undefined,
    close: async () => undefined,
  } as unknown as ClientMedia;
  return { media, sent, skipped };
}

test("keeps file and non-realtime FLAC PCM host-paced and bit-exact", async () => {
  const frames = [captureFrame(0), captureFrame(1), captureFrame(2)];
  const drops = [7];
  const source = arraySource(frames, { drops });
  const { media, sent, skipped } = memoryMedia({ codec: "flac" });
  const sleeps: number[] = [];
  let now = 1_000;
  let framesSent = 0;

  await runPcmSendLoop({
    source,
    media,
    isActive: () => true,
    onFrame: () => {
      framesSent += 1;
    },
    now: () => now,
    sleep: async (ms) => {
      sleeps.push(ms);
      now += ms;
      await flush();
    },
  });

  expect(sleeps).toEqual([FRAME_MS, FRAME_MS]);
  expect(sent).toEqual(frames);
  expect(framesSent).toBe(3);
  expect(skipped).toEqual([]);
  expect(drops).toEqual([7]);
});

test("paces a 10 ms source with its own frame duration", async () => {
  const frames = [captureFrame(0), captureFrame(1), captureFrame(2)];
  const source = { ...arraySource(frames), frameMs: 10 as const };
  const { media, sent } = memoryMedia();
  const sleeps: number[] = [];
  let now = 0;

  await runPcmSendLoop({
    source,
    media,
    isActive: () => true,
    onFrame: () => {},
    now: () => now,
    sleep: async (ms) => {
      sleeps.push(ms);
      now += ms;
    },
  });

  expect(sleeps).toEqual([10, 10]);
  expect(sent).toEqual(frames);
});

test("paces live PCM without bursting and applies drops before each send", async () => {
  const frames = [captureFrame(0), captureFrame(1)];
  const source = arraySource(frames, { realtime: true, drops: [2, 0] });
  const events: string[] = [];
  const { media, sent } = memoryMedia({
    onSkip: (count) => {
      events.push(`skip:${count}`);
    },
    onSend: (frame) => {
      events.push(`send:${frame.readUInt32LE(0)}`);
    },
  });
  const sleeps: number[] = [];
  const telemetry = new LatencyTelemetry({ enabled: true, now: () => 0 });
  let now = 1_000;

  await runPcmSendLoop({
    source,
    media,
    isActive: () => true,
    onFrame: () => {},
    telemetry,
    now: () => now,
    sleep: async (ms) => {
      sleeps.push(ms);
      now += ms;
    },
  });

  expect(sleeps).toEqual([FRAME_MS, FRAME_MS]);
  expect(sent).toEqual(frames);
  expect(events).toEqual(["skip:2", "send:0", "send:1"]);
  expect(telemetry.snapshot().filter((event) => event.event === "capture.read")).toEqual([
    { event: "capture.read", timestamp: 0, sampleIndex: 2 * FRAME_SAMPLES, detail: "live", value: 2 },
    { event: "capture.read", timestamp: 0, sampleIndex: 3 * FRAME_SAMPLES, detail: "live", value: 0 },
  ]);
});

test("resyncs an event-loop-style live backlog instead of bursting it", async () => {
  const raw = controlledPcmSource();
  const source = createLivePcmSource(raw.source, 4);
  const gate = deferred<void>();
  const sleeps: number[] = [];
  let active = true;
  let sends = 0;
  let now = 0;
  const { media, sent, skipped } = memoryMedia({
    onSend: async () => {
      sends += 1;
      if (sends === 1) {
        await gate.promise;
      }
    },
  });
  const running = runPcmSendLoop({
    source,
    media,
    isActive: () => active,
    onFrame: () => {
      if (sent.length === 2) {
        active = false;
      }
    },
    now: () => now,
    sleep: async (ms) => {
      sleeps.push(ms);
      now += ms;
      await flush();
    },
  });

  try {
    await raw.emit(captureFrame(0));
    for (let index = 1; index <= 5; index += 1) {
      await raw.emit(captureFrame(index));
    }
    gate.resolve();
    await running;

    expect(sent.map((frame) => frame.readUInt32LE(0))).toEqual([0, 5]);
    expect(skipped).toEqual([4]);
    expect(sleeps).toEqual([FRAME_MS]);
  } finally {
    gate.resolve();
    source.stop();
    await running;
  }
});

test("does not burst an immediately readable raw live backlog", async () => {
  const frames = Array.from({ length: 100 }, (_, index) => captureFrame(index));
  const source = createLivePcmSource(arraySource(frames), 4);
  const { media, sent, skipped } = memoryMedia();
  const sleeps: number[] = [];
  let now = 0;

  await runPcmSendLoop({
    source,
    media,
    isActive: () => true,
    onFrame: () => {},
    now: () => now,
    sleep: async (ms) => {
      sleeps.push(ms);
      now += ms;
      await new Promise<void>((resolve) => setImmediate(resolve));
    },
  });

  expect(sent.map((frame) => frame.readUInt32LE(0))).toEqual([0, 99]);
  expect(skipped.reduce((sum, count) => sum + count, 0)).toBeGreaterThanOrEqual(90);
  expect(sleeps).toEqual([FRAME_MS, FRAME_MS]);
});

test("yields and resyncs when the live schedule is less than 200 ms behind", async () => {
  const frames = Array.from({ length: 100 }, (_, index) => captureFrame(index));
  const source = createLivePcmSource(arraySource(frames), 4);
  const sleeps: number[] = [];
  let now = 0;
  let sends = 0;
  const { media, sent, skipped } = memoryMedia({
    onSend: () => {
      sends += 1;
      if (sends === 1) {
        now = 100;
      }
    },
  });

  await runPcmSendLoop({
    source,
    media,
    isActive: () => true,
    onFrame: () => {},
    now: () => now,
    sleep: async (ms) => {
      sleeps.push(ms);
      now += ms;
      await new Promise<void>((resolve) => setImmediate(resolve));
    },
  });

  expect(sent.map((frame) => frame.readUInt32LE(0))).toEqual([0, 99]);
  expect(skipped.reduce((sum, count) => sum + count, 0)).toBeGreaterThanOrEqual(90);
  expect(sleeps).toEqual([0, 0]);
});

test("stop releases a send loop waiting for live capture", async () => {
  const raw = controlledPcmSource();
  const source = createLivePcmSource(raw.source);
  const { media, sent } = memoryMedia();
  let active = true;
  const running = runPcmSendLoop({
    source,
    media,
    isActive: () => active,
    onFrame: () => {},
  });
  await flush();
  active = false;
  source.stop();

  await running;
  expect(sent).toEqual([]);
  expect(raw.stopped).toBe(true);
});

test("a live capture error rejects the send loop without background fallout", async () => {
  const raw = controlledPcmSource();
  const source = createLivePcmSource(raw.source);
  const { media } = memoryMedia();
  const failure = new Error("capture failed");
  const running = runPcmSendLoop({
    source,
    media,
    isActive: () => true,
    onFrame: () => {},
  });
  const observed = running.then(() => null, (error: unknown) => error);
  try {
    await raw.fail(failure);
    expect(await observed).toBe(failure);
  } finally {
    source.stop();
  }
});
