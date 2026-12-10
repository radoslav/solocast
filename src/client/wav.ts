import { BYTES_PER_SAMPLE_FRAME, FRAME_CHANNELS, FRAME_MS, SAMPLE_RATE, frameBytesFor, type OpusFrameSize } from "../shared/constants.ts";
import { spawnCommand, type Spawned } from "../shared/process.ts";
import { collectText } from "../shared/stdio.ts";

export const LIVE_PCM_QUEUE_FRAMES = 10;

export type PcmSource = {
  /** Realtime sources are capture-paced and may discard stale PCM. */
  readonly realtime?: boolean;
  nextFrame(): Promise<Buffer | null>;
  /** Returns and clears the number of unsent frames discarded by a realtime source. */
  takeDroppedFrames?(): number;
  readonly frameMs?: OpusFrameSize;
  /** Selects the read block size before media streaming starts. */
  setFrameSize?(frameMs: OpusFrameSize): void;
  stop(): void;
};

export interface OpenPcmSourceOptions {
  readonly realtime?: boolean;
  readonly frameMs?: OpusFrameSize;
}

export function openPcmSource(cmd: readonly string[], label: string, options: OpenPcmSourceOptions = {}): PcmSource {
  const proc = spawnCommand(cmd, { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  if (!proc.stdout) {
    throw new Error("missing stdout");
  }
  const source = readPcmFrames(proc, label, options.frameMs ?? FRAME_MS);
  return options.realtime ? createLivePcmSource(source) : source;
}

export function openFileSource(path: string, frameMs: OpusFrameSize = FRAME_MS): PcmSource {
  return openPcmSource(
    [
      "ffmpeg",
      "-hide_banner",
      "-loglevel",
      "error",
      "-i",
      path,
      "-vn",
      "-af",
      `aresample=${SAMPLE_RATE}:resampler=swr:filter_size=64:phase_shift=10:cutoff=0.97`,
      "-f",
      "s16le",
      "-acodec",
      "pcm_s16le",
      "-ar",
      String(SAMPLE_RATE),
      "-ac",
      String(FRAME_CHANNELS),
      "pipe:1",
    ],
    "ffmpeg",
    { frameMs },
  );
}

export function createLivePcmSource(source: PcmSource, queueFrames = LIVE_PCM_QUEUE_FRAMES): PcmSource {
  if (!Number.isInteger(queueFrames) || queueFrames < 1) {
    throw new RangeError("live PCM queue capacity must be a positive integer");
  }
  const frames: Buffer[] = [];
  const waiters: {
    resolve(frame: Buffer | null): void;
    reject(error: unknown): void;
  }[] = [];
  let dropped = 0;
  let stopped = false;
  let ended = false;
  let failed = false;
  let failure: unknown;

  const resolveWaiters = (frame: Buffer | null) => {
    for (const waiter of waiters.splice(0)) {
      waiter.resolve(frame);
    }
  };
  const rejectWaiters = (error: unknown) => {
    for (const waiter of waiters.splice(0)) {
      waiter.reject(error);
    }
  };

  void (async () => {
    try {
      while (!stopped) {
        const frame = await source.nextFrame();
        if (stopped) {
          return;
        }
        if (frame === null) {
          ended = true;
          resolveWaiters(null);
          return;
        }
        const waiter = waiters.shift();
        if (waiter) {
          waiter.resolve(frame);
          continue;
        }
        while (frames.length >= queueFrames) {
          frames.shift();
          dropped += 1;
        }
        frames.push(frame);
      }
    } catch (error) {
      if (stopped) {
        return;
      }
      failed = true;
      failure = error;
      rejectWaiters(error);
    }
  })();

  return {
    realtime: true,
    get frameMs() {
      return source.frameMs;
    },
    setFrameSize(frameMs) {
      frames.length = 0;
      dropped = 0;
      source.setFrameSize?.(frameMs);
    },
    async nextFrame() {
      if (stopped) {
        return null;
      }
      if (frames.length > 0) {
        // Resync a delayed consumer to the newest capture instead of bursting queued PCM.
        dropped += frames.length - 1;
        const frame = frames.pop();
        frames.length = 0;
        return frame ?? null;
      }
      if (failed) {
        throw failure;
      }
      if (ended) {
        return null;
      }
      return new Promise<Buffer | null>((resolve, reject) => {
        waiters.push({ resolve, reject });
      });
    },
    takeDroppedFrames() {
      const count = dropped;
      dropped = 0;
      return count;
    },
    stop() {
      if (stopped) {
        return;
      }
      stopped = true;
      frames.length = 0;
      resolveWaiters(null);
      source.stop();
    },
  };
}

function readPcmFrames(proc: Spawned, label: string, initialFrameMs: OpusFrameSize): PcmSource {
  const stdout = proc.stdout;
  if (!stdout) {
    throw new Error("missing stdout");
  }
  const reader = stdout.getReader();
  let extra = Buffer.alloc(0);
  let frameMs = initialFrameMs;
  let frameBytes = frameBytesFor(frameMs);
  let stopped = false;
  let stderr = "";
  void collectText(proc.stderr).then((text) => {
    stderr = text;
  }).catch(() => undefined);
  return {
    realtime: false,
    get frameMs() {
      return frameMs;
    },
    setFrameSize(next) {
      frameMs = next;
      frameBytes = frameBytesFor(next);
    },
    async nextFrame() {
      if (stopped) {
        return null;
      }
      const chunks: Buffer[] = [];
      let have = extra.length;
      if (extra.length > 0) {
        chunks.push(extra);
        extra = Buffer.alloc(0);
      }
      while (have < frameBytes) {
        let value: Uint8Array | undefined;
        let eof = false;
        try {
          const next = await reader.read();
          value = next.value;
          eof = next.done;
        } catch (err) {
          if (stopped) {
            return null;
          }
          throw err;
        }
        if (stopped) {
          return null;
        }
        if (eof) {
          const tail = Buffer.concat(chunks);
          if (tail.length === 0) {
            const code = await proc.exited;
            if (!stopped && code !== 0) {
              throw new Error(stderr.trim() || `${label} exited ${code}`);
            }
            return null;
          }
          if (tail.length % BYTES_PER_SAMPLE_FRAME !== 0) {
            throw new RangeError("PCM byte length must be a multiple of 4 (s16le stereo)");
          }
          return tail;
        }
        if (!value) {
          continue;
        }
        const buf = Buffer.from(value);
        chunks.push(buf);
        have += buf.length;
      }
      const all = Buffer.concat(chunks);
      extra = Buffer.from(all.subarray(frameBytes));
      return Buffer.from(all.subarray(0, frameBytes));
    },
    stop() {
      stopped = true;
      try {
        proc.kill("SIGTERM");
      } catch {
        return;
      }
    },
  };
}
