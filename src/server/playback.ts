import { FRAME_CHANNELS, SAMPLE_RATE } from "../shared/constants.ts";
import { spawnCommand } from "../shared/process.ts";
import { sleep } from "../shared/sleep.ts";
import { collectText } from "../shared/stdio.ts";

export type Playback = {
  write(pcm: Buffer): void | Promise<void>;
  finish(): Promise<void>;
  abort(): void;
  readonly aborted: boolean;
};

export type PlaybackOptions = {
  readonly latencyMs?: number;
};

export type PlaybackFactory = (options?: PlaybackOptions) => Playback | Promise<Playback>;

export type MemoryPlayback = Playback & {
  frames: Buffer[];
  finished: boolean;
};

const LATENCY_MS = 80;

export function createMemoryPlayback(): MemoryPlayback {
  const frames: Buffer[] = [];
  let aborted = false;
  let finished = false;
  return {
    frames,
    get finished() {
      return finished;
    },
    get aborted() {
      return aborted;
    },
    write(pcm) {
      if (aborted || finished) {
        return;
      }
      frames.push(Buffer.from(pcm));
    },
    async finish() {
      if (!aborted) {
        finished = true;
      }
    },
    abort() {
      aborted = true;
    },
  };
}

export function paplayArgs(latencyMs: number): string[] {
  return [
    "paplay",
    "--playback",
    "--raw",
    "--format=s16le",
    `--rate=${SAMPLE_RATE}`,
    `--channels=${FRAME_CHANNELS}`,
    `--latency-msec=${latencyMs}`,
  ];
}

export async function createPaplayPlayback(options: PlaybackOptions = {}): Promise<Playback> {
  const proc = spawnCommand(
    paplayArgs(options.latencyMs ?? LATENCY_MS),
    { stdin: "pipe", stdout: "ignore", stderr: "pipe" },
  );
  if (!proc.stdin) {
    throw new Error("missing stdin");
  }
  const stdin = proc.stdin;
  let aborted = false;
  let finishPromise: Promise<void> | undefined;
  let stderr = "";
  void collectText(proc.stderr).then((text) => {
    stderr = text;
  });
  const early = await Promise.race([
    proc.exited.then((code) => code),
    sleep(100).then(() => null),
  ]);
  if (early !== null) {
    throw new Error(stderr.trim() || `paplay exited ${early}`);
  }
  return {
    get aborted() {
      return aborted;
    },
    async write(pcm) {
      if (aborted || finishPromise) {
        return;
      }
      if (proc.exitCode !== null) {
        throw new Error(stderr.trim() || `paplay exited ${proc.exitCode}`);
      }
      if (!stdin.write(pcm)) {
        await stdin.drain();
      }
    },
    finish() {
      if (aborted) {
        return Promise.resolve();
      }
      finishPromise ??= (async () => {
        await stdin.end();
        const code = await proc.exited;
        if (code !== 0) {
          throw new Error(stderr.trim() || `paplay exited ${code}`);
        }
      })();
      return finishPromise;
    },
    abort() {
      if (aborted) {
        return;
      }
      aborted = true;
      try {
        proc.kill("SIGTERM");
      } catch {
        return;
      }
    },
  };
}
