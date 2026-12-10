import { isVolumeLevel } from "../shared/message-parser.ts";
import { MAX_VOLUME } from "../shared/constants.ts";
import { spawnCommand } from "../shared/process.ts";
import { collectText } from "../shared/stdio.ts";

export type Volume = {
  read(): Promise<number | null>;
  set(level: number, origin?: object, seq?: number): Promise<void>;
  subscribe(listener: (level: number, origin?: object) => void): () => void;
  subscribeAccepted(listener: (level: number, revision: number, origin?: object, seq?: number) => void): () => void;
  generation(): number;
  cached(): number | undefined;
  published(): number | undefined;
  revision(): number;
};

type Waiter = {
  promise: Promise<void>;
  resolve: () => void;
  reject: (err: unknown) => void;
};

export function createVolume(options?: {
  read?: () => Promise<number>;
  write?: (level: number) => Promise<void>;
  log?: (message: string) => void;
  burstDelayMs?: number;
}): Volume {
  const readSink = options?.read ?? readDefaultSink;
  const writeSink = options?.write ?? writeDefaultSink;
  const burstDelayMs = options?.burstDelayMs ?? 100;
  let generation = 0;
  let chain = Promise.resolve();
  let cache: number | undefined;
  let publishedLevel: number | undefined;
  let acceptedRevision = 0;
  const listeners = new Set<(level: number, origin?: object) => void>();
  const acceptedListeners = new Set<(level: number, revision: number, origin?: object, seq?: number) => void>();
  let desired: number | undefined;
  let desiredOrigin: object | undefined;
  let applied: number | undefined;
  let writing = false;
  let lastWriteStart = Number.NEGATIVE_INFINITY;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let waiter: Waiter | undefined;

  function enqueue<T>(job: () => Promise<T>): Promise<T> {
    const run = chain.then(job, job);
    chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  function clearTimer(): void {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  }

  function supersedeWaiter(): void {
    const previous = waiter;
    waiter = undefined;
    previous?.resolve();
  }

  function settleWithoutWrite(): void {
    const current = waiter;
    waiter = undefined;
    desired = undefined;
    desiredOrigin = undefined;
    clearTimer();
    current?.resolve();
  }

  function notifyAccepted(level: number, origin?: object, seq?: number): void {
    acceptedRevision += 1;
    publishedLevel = level;
    for (const listener of acceptedListeners) {
      listener(level, acceptedRevision, origin, seq);
    }
  }

  function schedule(): void {
    if (desired === undefined) {
      return;
    }
    if (!writing && desired === applied) {
      settleWithoutWrite();
      return;
    }
    if (writing || timer !== undefined) {
      return;
    }
    const wait = burstDelayMs - (performance.now() - lastWriteStart);
    if (wait <= 0) {
      void writeLatest();
      return;
    }
    timer = setTimeout(() => {
      timer = undefined;
      void writeLatest();
    }, wait);
  }

  async function writeLatest(): Promise<void> {
    if (writing) {
      return;
    }
    const level = desired;
    if (level === undefined) {
      return;
    }
    const origin = desiredOrigin;
    if (level === applied) {
      settleWithoutWrite();
      return;
    }
    writing = true;
    lastWriteStart = performance.now();
    try {
      await enqueue(() => writeSink(level));
      applied = level;
      generation += 1;
      cache = level;
      for (const listener of listeners) {
        listener(level, origin);
      }
      if (desired === level) {
        const current = waiter;
        waiter = undefined;
        desired = undefined;
        desiredOrigin = undefined;
        current?.resolve();
      }
    } catch (err) {
      if (desired === level) {
        const current = waiter;
        waiter = undefined;
        desired = undefined;
        desiredOrigin = undefined;
        if (applied !== undefined) {
          notifyAccepted(applied);
        }
        current?.reject(err);
      }
    } finally {
      writing = false;
      schedule();
    }
  }

  return {
    generation() {
      return generation;
    },
    cached() {
      return cache;
    },
    published() {
      return publishedLevel;
    },
    revision() {
      return acceptedRevision;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    subscribeAccepted(listener) {
      acceptedListeners.add(listener);
      return () => {
        acceptedListeners.delete(listener);
      };
    },
    read() {
      const gen = generation;
      const revision = acceptedRevision;
      return enqueue(async () => {
        const level = await readSink();
        if (gen !== generation || revision !== acceptedRevision) {
          return null;
        }
        if (!isVolumeLevel(level)) {
          throw new Error("volume out of range");
        }
        cache = level;
        publishedLevel = level;
        return level;
      });
    },
    set(level, origin, seq) {
      if (!isVolumeLevel(level)) {
        return Promise.reject(new Error("invalid volume"));
      }
      notifyAccepted(level, origin, seq);
      if (!writing && desired === undefined && level === applied) {
        return Promise.resolve();
      }
      if (level === desired && waiter !== undefined) {
        desiredOrigin = origin;
        return waiter.promise;
      }
      supersedeWaiter();
      desired = level;
      desiredOrigin = origin;
      let resolve!: () => void;
      let reject!: (err: unknown) => void;
      const promise = new Promise<void>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      waiter = { promise, resolve, reject };
      schedule();
      return promise;
    },
  };
}

async function readDefaultSink(): Promise<number> {
  const text = await runWpctl(["get-volume", "@DEFAULT_AUDIO_SINK@"]);
  return parseWpctlVolume(text);
}

async function writeDefaultSink(level: number): Promise<void> {
  await runWpctl([
    "set-volume",
    "@DEFAULT_AUDIO_SINK@",
    formatWpctlVolume(level),
    "--limit",
    formatWpctlVolume(MAX_VOLUME),
  ]);
}

export function formatWpctlVolume(level: number): string {
  return String(level / 100);
}

export function parseWpctlVolume(text: string): number {
  const match = text.match(/Volume:\s*(\d+(?:\.\d+)?)/);
  if (!match) {
    throw new Error("volume unreadable");
  }
  return Math.round(Number(match[1]) * 100);
}

async function runWpctl(args: string[]): Promise<string> {
  const proc = spawnCommand(["wpctl", ...args], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    collectText(proc.stdout),
    collectText(proc.stderr),
  ]);
  if (code !== 0) {
    throw new Error(stderr.trim() || stdout.trim() || `wpctl exited ${code}`);
  }
  return stdout;
}
