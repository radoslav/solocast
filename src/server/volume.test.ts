import { expect, test } from "vitest";
import { createVolume, formatWpctlVolume, parseWpctlVolume } from "./volume.ts";
import { sleep } from "../shared/sleep.ts";

test("volume.set writes the first value immediately and coalesces a burst into one trailing write", async () => {
  const writes: number[] = [];
  const volume = createVolume({
    read: async () => 50,
    write: async (level) => {
      writes.push(level);
    },
    burstDelayMs: 20,
  });

  const promise1 = volume.set(10);
  const promise2 = volume.set(20);
  const promise3 = volume.set(30);

  await Promise.all([promise1, promise2, promise3]);
  expect(writes).toEqual([10, 30]);
});

test("volume.set throttles the interval instead of waiting for silence", async () => {
  const writes: number[] = [];
  const volume = createVolume({
    read: async () => 50,
    write: async (level) => {
      writes.push(level);
    },
    burstDelayMs: 60,
  });

  const promise1 = volume.set(10);
  await sleep(10);
  const promise2 = volume.set(20);
  await sleep(20);
  const promise3 = volume.set(30);
  await sleep(20);
  const promise4 = volume.set(40);

  // 60 ms after the first write the latest value is applied, even though the
  // last change arrived only ~10 ms ago. A debounce would still be waiting.
  await sleep(25);
  expect(writes).toEqual([10, 40]);
  await Promise.all([promise1, promise2, promise3, promise4]);
});

test("volume.set coalesces values that arrive while a write is in flight", async () => {
  const writes: number[] = [];
  let release: () => void = () => undefined;
  const volume = createVolume({
    read: async () => 50,
    write: async (level) => {
      writes.push(level);
      if (level === 10) {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      }
    },
    burstDelayMs: 10,
  });

  const promise1 = volume.set(10);
  await sleep(0);
  expect(writes).toEqual([10]);

  const promise2 = volume.set(20);
  const promise3 = volume.set(30);
  release();
  await Promise.all([promise1, promise2, promise3]);
  expect(writes).toEqual([10, 30]);
});

test("volume.set resolves superseded promises without an error", async () => {
  const writes: number[] = [];
  const volume = createVolume({
    read: async () => 50,
    write: async (level) => {
      writes.push(level);
    },
    burstDelayMs: 20,
  });

  const promise1 = volume.set(10);
  const promise2 = volume.set(20);
  const promise3 = volume.set(30);

  await expect(promise1).resolves.toBeUndefined();
  await expect(promise2).resolves.toBeUndefined();
  await expect(promise3).resolves.toBeUndefined();
  expect(writes).toEqual([10, 30]);
});

test("volume.set rejects a failed latest write and retries on the next set", async () => {
  const writes: number[] = [];
  let fail = true;
  const volume = createVolume({
    read: async () => 50,
    write: async (level) => {
      writes.push(level);
      if (fail) {
        throw new Error("wpctl failed");
      }
    },
    burstDelayMs: 10,
  });

  await expect(volume.set(40)).rejects.toThrow("wpctl failed");
  fail = false;
  await volume.set(50);
  expect(writes).toEqual([40, 50]);
});

test("volume.set skips a duplicate applied level and cancels a pending newer value", async () => {
  const writes: number[] = [];
  const volume = createVolume({
    read: async () => 50,
    write: async (level) => {
      writes.push(level);
    },
    burstDelayMs: 20,
  });

  const promise1 = volume.set(40);
  const promise2 = volume.set(50);
  const promise3 = volume.set(40);
  await Promise.all([promise1, promise2, promise3]);
  expect(writes).toEqual([40]);

  await volume.set(40);
  expect(writes).toEqual([40]);
});

test("volume.set notifies listeners and updates generation/cache only after applied writes", async () => {
  const notifications: number[] = [];
  const volume = createVolume({
    read: async () => 50,
    write: async () => {},
    burstDelayMs: 20,
  });

  volume.subscribe((level) => {
    notifications.push(level);
  });

  expect(volume.generation()).toBe(0);
  expect(volume.cached()).toBeUndefined();

  const promise1 = volume.set(10);
  const promise2 = volume.set(20);
  await Promise.all([promise1, promise2]);

  expect(notifications).toEqual([10, 20]);
  expect(volume.generation()).toBe(2);
  expect(volume.cached()).toBe(20);
});

test("volume.set notifies listeners with each applied value's origin", async () => {
  const originA = {};
  const originB = {};
  const notifications: Array<{ level: number; origin?: object }> = [];
  const volume = createVolume({
    read: async () => 50,
    write: async () => {},
    burstDelayMs: 20,
  });
  volume.subscribe((level, origin) => {
    notifications.push({ level, origin });
  });

  await volume.set(10, originA);
  await volume.set(20, originB);

  expect(notifications).toEqual([
    { level: 10, origin: originA },
    { level: 20, origin: originB },
  ]);
});

test("volume.set keeps the in-flight origin and uses the latest origin for a superseding value", async () => {
  const originA = {};
  const originB = {};
  const originC = {};
  const notifications: Array<{ level: number; origin?: object }> = [];
  let release: () => void = () => undefined;
  const volume = createVolume({
    read: async () => 50,
    write: async (level) => {
      if (level === 10) {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      }
    },
    burstDelayMs: 10,
  });
  volume.subscribe((level, origin) => {
    notifications.push({ level, origin });
  });

  const first = volume.set(10, originA);
  await sleep(0);
  const superseded = volume.set(20, originB);
  const latest = volume.set(20, originC);
  release();
  await Promise.all([first, superseded, latest]);

  expect(notifications).toEqual([
    { level: 10, origin: originA },
    { level: 20, origin: originC },
  ]);
});

test("accepted state is published immediately with revision and ACK metadata", async () => {
  const origin = {};
  const accepted: Array<{ level: number; revision: number; origin?: object; seq?: number }> = [];
  const writes: number[] = [];
  let release: () => void = () => undefined;
  const volume = createVolume({
    read: async () => 50,
    write: async (level) => {
      writes.push(level);
      if (level === 41) {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      }
    },
    burstDelayMs: 10,
  });
  volume.subscribeAccepted((level, revision, acceptedOrigin, seq) => {
    accepted.push({ level, revision, origin: acceptedOrigin, seq });
  });

  const first = volume.set(41, origin, 1);
  const latest = volume.set(42, origin, 2);
  expect(accepted).toEqual([
    { level: 41, revision: 1, origin, seq: 1 },
    { level: 42, revision: 2, origin, seq: 2 },
  ]);
  await sleep(0);
  expect(writes).toEqual([41]);
  release();
  await Promise.all([first, latest]);
  expect(writes).toEqual([41, 42]);
  expect(volume.published()).toBe(42);
  expect(volume.revision()).toBe(2);
});

test("duplicate applied level gets a new revision without another write", async () => {
  const revisions: number[] = [];
  const writes: number[] = [];
  const volume = createVolume({
    read: async () => 50,
    write: async (level) => {
      writes.push(level);
    },
  });
  volume.subscribeAccepted((_level, revision) => {
    revisions.push(revision);
  });

  await volume.set(10, undefined, 1);
  await volume.set(10, undefined, 2);

  expect(writes).toEqual([10]);
  expect(revisions).toEqual([1, 2]);
});

test("latest write failure publishes the previous applied level as a correction", async () => {
  const accepted: Array<{ level: number; revision: number; seq?: number }> = [];
  const volume = createVolume({
    read: async () => 50,
    write: async (level) => {
      if (level === 20) {
        throw new Error("wpctl failed");
      }
    },
  });
  await volume.set(10, undefined, 1);
  volume.subscribeAccepted((level, revision, _origin, seq) => {
    accepted.push({ level, revision, seq });
  });

  await expect(volume.set(20, undefined, 2)).rejects.toThrow("wpctl failed");

  expect(accepted).toEqual([
    { level: 20, revision: 2, seq: 2 },
    { level: 10, revision: 3, seq: undefined },
  ]);
  expect(volume.published()).toBe(10);
  expect(volume.revision()).toBe(3);
});

test("superseded write failure does not publish a correction", async () => {
  const accepted: Array<{ level: number; revision: number }> = [];
  const volume = createVolume({
    read: async () => 50,
    write: async (level) => {
      if (level === 10) {
        throw new Error("superseded failure");
      }
    },
    burstDelayMs: 10,
  });
  volume.subscribeAccepted((level, revision) => {
    accepted.push({ level, revision });
  });

  const first = volume.set(10, undefined, 1);
  const latest = volume.set(20, undefined, 2);
  await Promise.all([first, latest]);

  expect(accepted).toEqual([
    { level: 10, revision: 1 },
    { level: 20, revision: 2 },
  ]);
  expect(volume.published()).toBe(20);
  expect(volume.revision()).toBe(2);
});

test("volume.set rejects invalid volume levels", async () => {
  const volume = createVolume({
    read: async () => 50,
    write: async () => {},
  });

  await expect(volume.set(-1)).rejects.toThrow("invalid volume");
  await expect(volume.set(151)).rejects.toThrow("invalid volume");
  await expect(volume.set(NaN)).rejects.toThrow("invalid volume");
  await expect(volume.set(1.5)).rejects.toThrow("invalid volume");
});

test("formatWpctlVolume converts protocol levels to wpctl fractions", () => {
  expect(formatWpctlVolume(0)).toBe("0");
  expect(formatWpctlVolume(50)).toBe("0.5");
  expect(formatWpctlVolume(100)).toBe("1");
  expect(formatWpctlVolume(123)).toBe("1.23");
  expect(formatWpctlVolume(150)).toBe("1.5");
});

test("parseWpctlVolume reads fractions and ignores the muted flag", () => {
  expect(parseWpctlVolume("Volume: 1.00\n")).toBe(100);
  expect(parseWpctlVolume("Volume: 0.42 [MUTED]\n")).toBe(42);
  expect(parseWpctlVolume("Volume: 1.50\n")).toBe(150);
  expect(parseWpctlVolume("Volume: 1.235\n")).toBe(124);
});

test("parseWpctlVolume rejects unreadable output", () => {
  expect(() => parseWpctlVolume("Error: Object '@DEFAULT_AUDIO_SINK@' not found\n")).toThrow(
    "volume unreadable",
  );
});
