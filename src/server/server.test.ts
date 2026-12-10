import { expect, test } from "vitest";
import { createServer } from "node:net";
import { runClient } from "../client/run.ts";
import { encodeMessage, parseMessage } from "../shared/protocol.ts";
import { sleep } from "../shared/sleep.ts";
import { deferred, fakeVolume, openControl, sineSource, waitFor } from "../test/fixtures.ts";
import { startServer, type RunningServer } from "./listen.ts";
import { createMemoryPlayback, type MemoryPlayback } from "./playback.ts";
import { createVolume } from "./volume.ts";

test("a failed listen unsubscribes volume and does not retain the port", async () => {
  const occupied = createServer();
  await new Promise<void>((resolve, reject) => {
    occupied.once("error", reject);
    occupied.listen(0, "127.0.0.1", resolve);
  });
  const address = occupied.address();
  if (!address || typeof address === "string") {
    throw new Error("missing occupied address");
  }
  const base = fakeVolume();
  let unsubscribes = 0;
  const volume = {
    ...base,
    subscribeAccepted(listener: (level: number, revision: number, origin?: object, seq?: number) => void) {
      const unsubscribe = base.subscribeAccepted(listener);
      return () => {
        unsubscribes += 1;
        unsubscribe();
      };
    },
  };
  let running: RunningServer | undefined;
  try {
    await expect(startServer({ bind: "127.0.0.1", port: address.port, volume })).rejects.toMatchObject({ code: "EADDRINUSE" });
    expect(unsubscribes).toBe(1);

    await new Promise<void>((resolve) => occupied.close(() => resolve()));
    running = await startServer({ bind: "127.0.0.1", port: address.port, volume, createPlayback: () => createMemoryPlayback() });
    expect(running.port).toBe(address.port);
  } finally {
    await running?.stop();
    if (occupied.listening) {
      await new Promise<void>((resolve) => occupied.close(() => resolve()));
    }
  }
});

test("a ready replacement aborts the old session and the old client exits", async () => {
  const sinks: MemoryPlayback[] = [];
  const running = await startServer({
    bind: "127.0.0.1",
    port: 0,
    log() {},
    volume: fakeVolume(),
    createPlayback() {
      const sink = createMemoryPlayback();
      sinks.push(sink);
      return sink;
    },
  });
  try {
    const first = runClient({
      host: "127.0.0.1",
      port: running.port,
      source: sineSource(null),
    });
    await waitFor(() => (sinks[0]?.frames.length ?? 0) > 0, 15_000);
    const firstSink = sinks[0];
    if (!firstSink) {
      throw new Error("missing playback");
    }
    expect(firstSink.frames[0]?.length).toBeGreaterThan(0);

    const second = runClient({
      host: "127.0.0.1",
      port: running.port,
      source: sineSource(4),
    });
    const firstResult = await first;
    expect(firstResult.code, firstResult.reason).toBe(2);
    expect(firstSink.aborted).toBe(true);

    const secondResult = await second;
    expect(secondResult.code, secondResult.reason).toBe(0);
    expect(secondResult.framesSent).toBe(4);
    await waitFor(() => (sinks[1]?.frames.length ?? 0) > 0, 5_000);
    expect(sinks[1]?.frames[0]?.length).toBeGreaterThan(0);
  } finally {
    await running.stop();
  }
}, 30_000);

test("the server does not set the sink at startup", async () => {
  const writes: number[] = [];
  const volume = createVolume({
    read: async () => 10,
    write: async (level) => {
      writes.push(level);
    },
  });
  const running = await startServer({
    bind: "127.0.0.1",
    port: 0,
    log() {},
    volume,
    createPlayback() {
      return createMemoryPlayback();
    },
  });
  let control: Awaited<ReturnType<typeof openControl>> | undefined;
  try {
    control = await openControl(running.port);
    await sleep(50);
    expect(writes).toEqual([]);
    expect(control.lines.map((line) => parseMessage(line))).toEqual([
      { v: 1, type: "volume", level: 10, revision: 0 },
    ]);
  } finally {
    control?.socket.destroy();
    await running.stop();
  }
});

test("volume before offer sets the sink and ignores a stale read", async () => {
  const writes: number[] = [];
  const initialRead = deferred<number>();
  const volume = createVolume({
    read: () => initialRead.promise,
    write: async (level) => {
      writes.push(level);
    },
  });
  const baseSet = volume.set;
  let setRequested = 0;
  volume.set = (level, origin, seq) => {
    setRequested += 1;
    return baseSet(level, origin, seq);
  };
  const running = await startServer({
    bind: "127.0.0.1",
    port: 0,
    log() {},
    volume,
    createPlayback() {
      return createMemoryPlayback();
    },
  });
  let control: Awaited<ReturnType<typeof openControl>> | undefined;
  try {
    control = await openControl(running.port);
    const { socket, lines } = control;
    socket.write(encodeMessage({ v: 1, type: "volume", level: 40, seq: 1 }));
    await waitFor(() => setRequested === 1 && lines.length === 1);
    expect(lines.map((line) => parseMessage(line))).toEqual([
      { v: 1, type: "volume", level: 40, revision: 1, ack: 1 },
    ]);
    initialRead.resolve(10);
    await waitFor(() => writes.length === 1);
    await sleep(30);
    expect(writes).toEqual([40]);
    expect(lines.map((line) => parseMessage(line))).toEqual([
      { v: 1, type: "volume", level: 40, revision: 1, ack: 1 },
    ]);
  } finally {
    control?.socket.destroy();
    await running.stop();
  }
});

test("volume broadcasts accepted state and ACKs the origin", async () => {
  const writes: number[] = [];
  const volume = createVolume({
    read: async () => 10,
    write: async (level) => {
      writes.push(level);
    },
  });
  const running = await startServer({ bind: "127.0.0.1", port: 0, volume });
  const first = await openControl(running.port);
  const second = await openControl(running.port);
  try {
    await waitFor(() => [first, second].every((control) => control.lines.some((line) => line.includes('"level":10'))));
    first.lines.length = 0;
    second.lines.length = 0;

    first.socket.write(encodeMessage({ v: 1, type: "volume", level: 40, seq: 1 }));
    await waitFor(() => second.lines.some((line) => line.includes('"level":40')));
    second.socket.write(encodeMessage({ v: 1, type: "volume", level: 50, seq: 1 }));
    await waitFor(() => writes.at(-1) === 50 && first.lines.some((line) => line.includes('"level":50')));

    expect(writes).toEqual([40, 50]);
    expect(first.lines.map((line) => parseMessage(line))).toEqual([
      { v: 1, type: "volume", level: 40, revision: 1, ack: 1 },
      { v: 1, type: "volume", level: 50, revision: 2 },
    ]);
    expect(second.lines.map((line) => parseMessage(line))).toEqual([
      { v: 1, type: "volume", level: 40, revision: 1 },
      { v: 1, type: "volume", level: 50, revision: 2, ack: 1 },
    ]);
  } finally {
    first.socket.destroy();
    second.socket.destroy();
    await running.stop();
  }
});

test("volume rejects non-increasing seq without closing the connection", async () => {
  const writes: number[] = [];
  const volume = createVolume({
    read: async () => 10,
    write: async (level) => {
      writes.push(level);
    },
  });
  const running = await startServer({ bind: "127.0.0.1", port: 0, volume });
  const control = await openControl(running.port);
  try {
    await waitFor(() => control.lines.some((line) => line.includes('"level":10')));
    control.lines.length = 0;
    control.socket.write(encodeMessage({ v: 1, type: "volume", level: 40, seq: 1 }));
    control.socket.write(encodeMessage({ v: 1, type: "volume", level: 41, seq: 1 }));
    control.socket.write(encodeMessage({ v: 1, type: "volume", level: 42, seq: 2 }));

    await waitFor(() => writes.at(-1) === 42 && control.lines.length === 3);
    expect(control.lines.map((line) => parseMessage(line))).toEqual([
      { v: 1, type: "volume", level: 40, revision: 1, ack: 1 },
      { v: 1, type: "error", code: "invalid_volume", fatal: false, message: "invalid volume" },
      { v: 1, type: "volume", level: 42, revision: 2, ack: 2 },
    ]);
  } finally {
    control.socket.destroy();
    await running.stop();
  }
});
