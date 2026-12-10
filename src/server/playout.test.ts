import { afterEach, describe, expect, test, vi } from "vitest";
import { FRAME_BYTES, FRAME_SAMPLES, SAMPLE_RATE } from "../shared/constants.ts";
import { LatencyTelemetry } from "../shared/latency.ts";
import { createPcmPlayer, OPUS_DRIFT_CONTROL, PCM_PLAYER_CONSTANTS, PCM_PLAYER_TESTING, type DriftControl } from "./playout.ts";
import { createMemoryPlayback, type Playback } from "./playback.ts";
import { deferred, flush, waitFor } from "../test/fixtures.ts";

function block(index: number, samples: number, discontinuity = false) {
  const pcm = Buffer.alloc(samples * 4);
  for (let sample = 0; sample < samples; sample += 1) {
    pcm.writeInt16LE((index + sample) % 20_000, sample * 4);
    pcm.writeInt16LE(-((index + sample) % 20_000), sample * 4 + 2);
  }
  return { sampleIndex: index, sampleCount: samples, pcm, discontinuity };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function advanceTimers(ms: number): Promise<void> {
  vi.advanceTimersByTime(ms);
  await flush();
}

function simulateDrift(sourceRate: number, seconds: number, control?: DriftControl) {
  const targetSamples = SAMPLE_RATE * 0.1;
  let queueSamples = targetSamples;
  let rate = 1;
  let minQueueMs = 100;
  let maxQueueMs = 100;
  for (let second = 0; second < seconds; second += 1) {
    queueSamples += (sourceRate - rate) * SAMPLE_RATE;
    rate = PCM_PLAYER_TESTING.nextPlaybackRate(rate, queueSamples - targetSamples, targetSamples, control);
    const queueMs = queueSamples * 1000 / SAMPLE_RATE;
    minQueueMs = Math.min(minQueueMs, queueMs);
    maxQueueMs = Math.max(maxQueueMs, queueMs);
  }
  return {
    rate,
    errorMs: (queueSamples - targetSamples) * 1000 / SAMPLE_RATE,
    minQueueMs,
    maxQueueMs,
  };
}

describe("PCM playout", () => {
  test("finish plays a short stream below the prebuffer", async () => {
    const playback = createMemoryPlayback();
    const player = createPcmPlayer({ playback, targetMs: 1000 });
    player.activate();
    player.enqueue(block(0, 960));
    player.enqueue(block(960, 480));
    await player.finish();
    expect(playback.finished).toBe(true);
    expect(playback.frames).toHaveLength(2);
    expect(Buffer.concat(playback.frames).length).toBe((960 + 480) * 4);
  });

  test("accepts variable blocks and keeps PCM contiguous", async () => {
    const playback = createMemoryPlayback();
    const player = createPcmPlayer({ playback, targetMs: 0 });
    const input = block(0, FRAME_SAMPLES * 2);
    player.enqueue(input);
    player.activate();
    await player.finish();
    expect(playback.frames).toHaveLength(2);
    expect(Buffer.concat(playback.frames)).toEqual(input.pcm);
  });

  test("copies a view into a larger buffer so later parent writes do not leak", async () => {
    const playback = createMemoryPlayback();
    const player = createPcmPlayer({ playback, targetMs: 0 });
    const parent = new Uint8Array(FRAME_BYTES * 2);
    const view = parent.subarray(16, 16 + FRAME_BYTES);
    for (let index = 0; index < view.length; index += 1) {
      view[index] = (index * 7) & 0xff;
    }
    const expected = Buffer.from(view);
    player.enqueue({ sampleIndex: 0, sampleCount: FRAME_SAMPLES, pcm: view });
    parent.fill(0);
    player.activate();
    await player.finish();
    expect(Buffer.concat(playback.frames)).toEqual(expected);
  });

  test("plays an owned Uint8Array bit-exactly", async () => {
    const playback = createMemoryPlayback();
    const player = createPcmPlayer({ playback, targetMs: 0 });
    const pcm = new Uint8Array(FRAME_BYTES);
    for (let index = 0; index < pcm.length; index += 1) {
      pcm[index] = (index * 13) & 0xff;
    }
    const expected = Buffer.from(pcm);
    player.enqueue({ sampleIndex: 0, sampleCount: FRAME_SAMPLES, pcm });
    player.activate();
    await player.finish();
    expect(Buffer.concat(playback.frames)).toEqual(expected);
  });

  test("requires an explicit discontinuity for a source-index jump", async () => {
    const playback = createMemoryPlayback();
    const errors: Error[] = [];
    const player = createPcmPlayer({ playback, targetMs: 0, onError: (err) => errors.push(err) });
    player.enqueue(block(0, 960));
    player.enqueue(block(5000, 960));
    expect(errors).toHaveLength(1);
    expect(player.aborted).toBe(true);

    const secondPlayback = createMemoryPlayback();
    const second = createPcmPlayer({ playback: secondPlayback, targetMs: 0 });
    second.enqueue(block(0, 960));
    second.enqueue(block(5000, 960, true));
    second.activate();
    await second.finish();
    expect(secondPlayback.frames.length).toBeGreaterThan(0);
  });

  test("defaults to a four-second queue and overflow resyncs to target", async () => {
    const playback = createMemoryPlayback();
    const player = createPcmPlayer({ playback, targetMs: 1000 });
    for (let index = 0; index < 200; index += 1) {
      player.enqueue(block(index * 960, 960));
    }
    expect(player.bufferedSamples).toBe(PCM_PLAYER_CONSTANTS.MAX_BUFFER_SAMPLES);
    expect(player.droppedBlocks).toBe(0);
    player.enqueue(block(200 * 960, 960));
    expect(player.droppedBlocks).toBeGreaterThan(0);
    expect(player.bufferedSamples).toBe(48_000);
    player.abort();
    expect(player.aborted).toBe(true);
  });

  test("overflow drops a partial head and retains exactly targetSamples", async () => {
    const playback = createMemoryPlayback();
    const errors: Error[] = [];
    const player = createPcmPlayer({ playback, targetMs: 100, maxBufferMs: 400, onError: (err) => errors.push(err) });
    for (let index = 0; index < 20; index += 1) {
      player.enqueue(block(index * 1_000, 1_000));
    }
    expect(player.bufferedSamples).toBe(4_800);
    expect(player.droppedBlocks).toBe(16);
    player.enqueue(block(20_000, 1_000));
    await player.finish();
    expect(errors).toEqual([]);
    expect(player.rebuffers).toBe(0);
    expect(Buffer.concat(playback.frames)).toEqual(block(15_200, 5_800).pcm);
  });

  test("low-latency buffering accepts a 60 ms burst before a bounded resync", async () => {
    const playback = createMemoryPlayback();
    const errors: Error[] = [];
    const telemetry = new LatencyTelemetry({ enabled: true, now: () => 0 });
    const player = createPcmPlayer({ playback, targetMs: 100, maxBufferMs: 160, telemetry, onError: (err) => errors.push(err) });
    for (let index = 0; index < 8; index += 1) {
      player.enqueue(block(index * 960, 960));
    }
    expect(player.bufferedSamples).toBe(7_680);
    expect(player.droppedBlocks).toBe(0);

    player.enqueue(block(7_680, 960));

    expect(player.bufferedSamples).toBe(4_800);
    expect(player.droppedBlocks).toBe(4);
    expect(telemetry.snapshot().find((event) => event.event === "drop")).toMatchObject({ value: 80, queueMs: 100 });
    expect(errors).toEqual([]);
    await player.finish();
    expect(Buffer.concat(playback.frames)).toEqual(block(3_840, 4_800).pcm);
    expect(errors).toEqual([]);
  });

  test("5-40 keeps 100 ms headroom and resyncs only above its 120 ms ceiling", async () => {
    const playback = createMemoryPlayback();
    const player = createPcmPlayer({ playback, targetMs: 20, maxBufferMs: 120 });
    for (let index = 0; index < 24; index += 1) {
      player.enqueue(block(index * 240, 240));
    }
    expect(player.bufferedSamples).toBe(5_760);
    expect(player.droppedBlocks).toBe(0);

    player.enqueue(block(24 * 240, 240));

    expect(player.bufferedSamples).toBe(960);
    expect(player.droppedBlocks).toBeGreaterThan(0);
    await player.finish();
    expect(Buffer.concat(playback.frames)).toEqual(block(5_040, 960).pcm);
  });

  test("partial resync preserves retained PCM and source-index continuity", async () => {
    const playback = createMemoryPlayback();
    const errors: Error[] = [];
    const player = createPcmPlayer({ playback, targetMs: 100, onError: (err) => errors.push(err) });
    for (let index = 0; index < 10; index += 1) {
      player.enqueue(block(index * 1_000, 1_000));
    }
    player.resync(4_750);
    expect(player.bufferedSamples).toBe(4_750);
    expect(player.droppedBlocks).toBe(6);
    expect(player.rebuffers).toBe(0);
    player.enqueue(block(10_000, 1_000));
    await player.finish();
    expect(errors).toEqual([]);
    expect(Buffer.concat(playback.frames)).toEqual(block(5_250, 5_750).pcm);

    const invalid = createPcmPlayer({ playback: createMemoryPlayback(), targetMs: 100, onError: (err) => errors.push(err) });
    invalid.enqueue(block(0, 1_000));
    invalid.resync(500);
    invalid.enqueue(block(2_000, 1_000));
    expect(errors).toHaveLength(1);
    expect(invalid.aborted).toBe(true);
  });

  test("resync to zero clears audio and accepts a fresh source index", async () => {
    const playback = createMemoryPlayback();
    const errors: Error[] = [];
    const player = createPcmPlayer({ playback, targetMs: 0, onError: (err) => errors.push(err) });
    player.enqueue(block(0, 2_000));
    player.resync(0);
    expect(player.bufferedSamples).toBe(0);
    expect(player.rebuffers).toBe(0);
    player.enqueue(block(50_000, 960));
    await player.finish();
    expect(errors).toEqual([]);
    expect(player.rebuffers).toBe(0);
    expect(Buffer.concat(playback.frames)).toEqual(block(50_000, 960).pcm);
  });

  test("playback finish waits for outstanding backpressured writes", async () => {
    const gate = deferred<void>();
    let finished = false;
    const writes: Buffer[] = [];
    const playback: Playback = {
      aborted: false,
      async write(pcm) {
        writes.push(Buffer.from(pcm));
        if (writes.length === 1) {
          await gate.promise;
        }
      },
      async finish() {
        finished = true;
      },
      abort() {},
    };
    const player = createPcmPlayer({ playback, targetMs: 0 });
    player.enqueue(block(0, FRAME_SAMPLES * 2));
    player.activate();
    const finishing = player.finish();
    await waitFor(() => writes.length === 1);
    expect(finished).toBe(false);
    gate.resolve();
    await finishing;
    expect(finished).toBe(true);
    expect(Buffer.concat(writes)).toHaveLength(FRAME_BYTES * 2);
  });

  test("PCM completing a partial block before its deadline avoids rebuffer", async () => {
    vi.useFakeTimers();
    let now = 1_000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const firstWrite = deferred<void>();
    const writes: Buffer[] = [];
    const playback: Playback = {
      aborted: false,
      write(pcm) {
        writes.push(Buffer.from(pcm));
        if (writes.length === 1) {
          firstWrite.resolve();
        }
      },
      async finish() {},
      abort() {},
    };
    const player = createPcmPlayer({ playback, targetMs: 0 });
    player.enqueue(block(0, 1_440));
    player.activate();
    await firstWrite.promise;
    await flush();
    expect(player.bufferedSamples).toBe(480);
    expect(player.playoutDeadline).toBe(1_020);

    now = 1_019;
    await advanceTimers(19);
    expect(player.rebuffers).toBe(0);
    player.enqueue(block(1_440, 480));
    await flush();
    expect(writes).toHaveLength(2);
    expect(player.rebuffers).toBe(0);
    await player.finish();
    expect(player.rebuffers).toBe(0);
  });

  test("completing the last output write does not move the missing-block deadline", async () => {
    vi.useFakeTimers();
    let now = 1_000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const firstWrite = deferred<void>();
    const gate = deferred<void>();
    const playback: Playback = {
      aborted: false,
      async write() {
        firstWrite.resolve();
        await gate.promise;
      },
      async finish() {},
      abort() {},
    };
    const player = createPcmPlayer({ playback, targetMs: 0 });
    try {
      player.enqueue(block(0, FRAME_SAMPLES));
      player.activate();
      await firstWrite.promise;
      expect(player.playoutDeadline).toBe(1_020);

      gate.resolve();
      await flush();

      expect(player.playoutDeadline).toBe(1_020);
      await player.finish();
    } finally {
      gate.resolve();
      player.abort();
    }
  });

  test("a persistent underrun rebuffers once after the missing-block deadline", async () => {
    vi.useFakeTimers();
    let now = 1_000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const firstWrite = deferred<void>();
    const playback: Playback = {
      aborted: false,
      write() {
        firstWrite.resolve();
      },
      async finish() {},
      abort() {},
    };
    const player = createPcmPlayer({ playback, targetMs: 0 });
    player.enqueue(block(0, 960));
    player.activate();
    await firstWrite.promise;
    await flush();
    expect(player.playoutDeadline).toBe(1_020);

    now = 1_019;
    await advanceTimers(19);
    expect(player.rebuffers).toBe(0);
    now = 1_020;
    await advanceTimers(1);
    expect(player.rebuffers).toBe(1);
    expect(player.playoutDeadline).toBeUndefined();
    now = 5_000;
    await advanceTimers(500);
    expect(player.rebuffers).toBe(1);
    await player.finish();
    expect(player.rebuffers).toBe(1);
  });

  test("a stalled write times out once and handles its late rejection", async () => {
    vi.useFakeTimers();
    const firstWrite = deferred<void>();
    let rejectWrite!: (err: Error) => void;
    const stalled = new Promise<void>((_, reject) => {
      rejectWrite = reject;
    });
    let playbackAborted = false;
    const errors: Error[] = [];
    const playback: Playback = {
      get aborted() {
        return playbackAborted;
      },
      write() {
        firstWrite.resolve();
        return stalled;
      },
      async finish() {},
      abort() {
        playbackAborted = true;
      },
    };
    const player = createPcmPlayer({ playback, targetMs: 0, writeTimeoutMs: 50, onError: (err) => errors.push(err) });
    player.enqueue(block(0, 960));
    player.activate();
    await firstWrite.promise;
    await advanceTimers(49);
    expect(errors).toEqual([]);
    expect(player.aborted).toBe(false);
    await advanceTimers(1);
    expect(player.aborted).toBe(true);
    expect(playbackAborted).toBe(true);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(Error);
    expect(errors[0]).toMatchObject({ code: "playback_error" });

    rejectWrite(new Error("late write failure"));
    await flush();
    expect(errors).toHaveLength(1);
    await player.finish();
  });

  test("write timeout is disabled by default", async () => {
    vi.useFakeTimers();
    const firstWrite = deferred<void>();
    const gate = deferred<void>();
    const errors: Error[] = [];
    const playback: Playback = {
      aborted: false,
      async write() {
        firstWrite.resolve();
        await gate.promise;
      },
      async finish() {},
      abort() {},
    };
    const player = createPcmPlayer({ playback, targetMs: 0, onError: (err) => errors.push(err) });
    player.enqueue(block(0, 960));
    player.activate();
    await firstWrite.promise;
    await advanceTimers(10_000);
    expect(errors).toEqual([]);
    expect(player.aborted).toBe(false);
    const finishing = player.finish();
    gate.resolve();
    await finishing;
    expect(errors).toEqual([]);
  });

  test("records playback drain duration without adding a rebuffer", async () => {
    vi.useFakeTimers();
    let now = 1_000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const firstWrite = deferred<void>();
    const gate = deferred<void>();
    const telemetry = new LatencyTelemetry({ enabled: true });
    const playback: Playback = {
      aborted: false,
      write() {
        firstWrite.resolve();
        return gate.promise;
      },
      async finish() {},
      abort() {},
    };
    const player = createPcmPlayer({ playback, targetMs: 0, telemetry });
    player.enqueue(block(0, 960));
    player.activate();
    await firstWrite.promise;
    const finishing = player.finish();

    now = 1_025;
    gate.resolve();
    await finishing;

    expect(telemetry.snapshot().find((event) => event.event === "playback.drain")).toMatchObject({ value: 25 });
    expect(player.rebuffers).toBe(0);
  });

  test("playout deadline includes PCM queued before the next missing block", async () => {
    let now = 1_000;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    const firstWrite = deferred<void>();
    const gate = deferred<void>();
    let writes = 0;
    const playback: Playback = {
      aborted: false,
      async write() {
        writes += 1;
        if (writes === 1) {
          firstWrite.resolve();
          await gate.promise;
        }
      },
      async finish() {},
      abort() {},
    };
    const player = createPcmPlayer({ playback, targetMs: 200 });
    try {
      player.activate();
      for (let index = 0; index < 10; index += 1) {
        player.enqueue(block(index * 960, 960));
      }
      await firstWrite.promise;

      expect(player.bufferedSamples).toBe(9 * 960);
      expect(player.playoutDeadline).toBe(1_200);
      now = 2_000;
      gate.resolve();
      await player.finish();
    } finally {
      gate.resolve();
      player.abort();
      clock.mockRestore();
    }
  });

  test("playout deadline stops at an adaptive-rate rebuffer", () => {
    expect(PCM_PLAYER_TESTING.nextMissingPlayoutDeadline(1_000, 956, 1.002, 0.2, true)).toBe(1_020);
    expect(PCM_PLAYER_TESTING.nextMissingPlayoutDeadline(1_000, 1_918, 1.002, 0, true)).toBe(1_040);
    expect(PCM_PLAYER_TESTING.nextMissingPlayoutDeadline(1_000, 961, 1.002, 0, true)).toBe(1_020);
    expect(PCM_PLAYER_TESTING.nextMissingPlayoutDeadline(1_020, 0, 1, 0, false)).toBe(1_020);
  });

  test("records playback and resync telemetry", async () => {
    const telemetry = new LatencyTelemetry({ enabled: true, now: () => 0 });
    const playback = createMemoryPlayback();
    const player = createPcmPlayer({ playback, targetMs: 0, telemetry });
    player.enqueue(block(0, FRAME_SAMPLES));
    player.resync(0);
    player.enqueue(block(FRAME_SAMPLES, FRAME_SAMPLES));
    player.activate();
    await player.finish();

    expect(telemetry.snapshot().map((event) => event.event)).toEqual([
      "drop",
      "resync",
      "playback.write",
      "playback.drain",
    ]);
    expect(telemetry.snapshot()[0]).toMatchObject({ value: 20, queueMs: 0 });
  });

  test("resampling follows the streaming input/output ratio", () => {
    const downInput = Buffer.alloc(5 * 4);
    for (let index = 0; index < 5; index += 1) {
      downInput.writeInt16LE(index * 4, index * 4);
      downInput.writeInt16LE(index * 4, index * 4 + 2);
    }
    const down = PCM_PLAYER_TESTING.resample(downInput, 5, 4);
    expect(Array.from({ length: 4 }, (_, index) => down.readInt16LE(index * 4))).toEqual([0, 5, 10, 15]);

    const upInput = Buffer.alloc(4 * 4);
    for (let index = 0; index < 4; index += 1) {
      upInput.writeInt16LE(index * 4, index * 4);
      upInput.writeInt16LE(index * 4, index * 4 + 2);
    }
    const up = PCM_PLAYER_TESTING.resample(upInput, 4, 5);
    expect(Array.from({ length: 5 }, (_, index) => up.readInt16LE(index * 4))).toEqual([0, 3, 6, 10, 12]);
  });
});

describe("Playback rate control", () => {
  test("keeps the default FLAC controller bounded and symmetric", () => {
    const targetSamples = SAMPLE_RATE * 0.1;
    expect(PCM_PLAYER_TESTING.nextPlaybackRate(1, SAMPLE_RATE / 50, targetSamples)).toBe(1);
    expect(PCM_PLAYER_TESTING.nextPlaybackRate(1, SAMPLE_RATE * 0.04, targetSamples)).toBeCloseTo(1.00002, 10);
    expect(PCM_PLAYER_TESTING.nextPlaybackRate(1, -SAMPLE_RATE * 0.04, targetSamples)).toBeCloseTo(0.99998, 10);

    let high = 1;
    let low = 1;
    for (let index = 0; index < 100; index += 1) {
      high = PCM_PLAYER_TESTING.nextPlaybackRate(high, SAMPLE_RATE * 10, targetSamples);
      low = PCM_PLAYER_TESTING.nextPlaybackRate(low, -SAMPLE_RATE * 10, targetSamples);
    }
    expect(high).toBeCloseTo(1.002, 6);
    expect(low).toBeCloseTo(0.998, 6);
  });

  test("applies the Opus deadband, horizon, smoothing and 0.8% cap", () => {
    const targetSamples = SAMPLE_RATE * 0.1;
    const control = OPUS_DRIFT_CONTROL;
    expect(PCM_PLAYER_TESTING.nextPlaybackRate(1, SAMPLE_RATE * 0.005, targetSamples, control)).toBe(1);
    expect(PCM_PLAYER_TESTING.nextPlaybackRate(1, -SAMPLE_RATE * 0.005, targetSamples, control)).toBe(1);
    expect(PCM_PLAYER_TESTING.nextPlaybackRate(1, SAMPLE_RATE * 0.02, targetSamples, control)).toBeCloseTo(1.001, 12);
    expect(PCM_PLAYER_TESTING.nextPlaybackRate(1, -SAMPLE_RATE * 0.02, targetSamples, control)).toBeCloseTo(0.999, 12);
    expect(PCM_PLAYER_TESTING.nextPlaybackRate(1.004, 0, targetSamples, control)).toBeCloseTo(1.003, 12);

    let high = 1;
    let low = 1;
    for (let index = 0; index < 100; index += 1) {
      high = PCM_PLAYER_TESTING.nextPlaybackRate(high, SAMPLE_RATE * 10, targetSamples, control);
      low = PCM_PLAYER_TESTING.nextPlaybackRate(low, -SAMPLE_RATE * 10, targetSamples, control);
    }
    expect(high).toBeCloseTo(1.008, 12);
    expect(low).toBeCloseTo(0.992, 12);
  });

  test("stabilizes a source running 0.4% fast without growing playback latency", () => {
    const responsive = simulateDrift(1.004, 120, OPUS_DRIFT_CONTROL);
    const legacy = simulateDrift(1.004, 120);

    expect(responsive.minQueueMs).toBeGreaterThan(0);
    expect(responsive.maxQueueMs).toBeLessThan(160);
    expect(responsive.errorMs).toBeCloseTo(20, 1);
    expect(responsive.rate).toBeCloseTo(1.004, 5);
    expect(responsive.maxQueueMs).toBeLessThan(legacy.maxQueueMs);
  });

  test("stabilizes a source running 0.4% slow without draining the buffer", () => {
    const result = simulateDrift(0.996, 120, OPUS_DRIFT_CONTROL);

    expect(result.minQueueMs).toBeGreaterThan(0);
    expect(result.maxQueueMs).toBeLessThan(160);
    expect(result.errorMs).toBeCloseTo(-20, 1);
    expect(result.rate).toBeCloseTo(0.996, 5);
  });
});
