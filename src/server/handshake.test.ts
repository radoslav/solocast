import { expect, test } from "vitest";
import { runClient } from "../client/run.ts";
import { encodeMessage } from "../shared/protocol.ts";
import { deferred, offer, openControl, openRawControl, sineSource, waitFor, helloMessage } from "../test/fixtures.ts";
import { createMemoryPlayback } from "./playback.ts";
import { startServer } from "./listen.ts";
import { createVolume } from "./volume.ts";
import { createStatus } from "./status/index.ts";
import { startStatusServer } from "./status/serve.ts";
import { sleep } from "../shared/sleep.ts";
import { stubMedia } from "../test/media.ts";

test("offer before hello is rejected without allocating media", async () => {
  let created = 0;
  const server = await startServer({
    bind: "127.0.0.1",
    port: 0,
    createMedia: () => {
      created += 1;
      throw new Error("must not allocate");
    },
  });
  const control = await openRawControl(server.port);
  try {
    control.socket.write(encodeMessage(offer(1)));
    await waitFor(() => control.lines.some((line) => line.includes("invalid_state")));
    expect(created).toBe(0);
  } finally {
    control.socket.destroy();
    await server.stop();
  }
});

test("hello requires the configured token and accepts it for Node", async () => {
  const server = await startServer({
    bind: "127.0.0.1",
    port: 0,
    authToken: "secret",
    createPlayback: () => createMemoryPlayback(),
  });
  const missing = await openRawControl(server.port);
  const wrong = await openRawControl(server.port);
  try {
    missing.socket.write(encodeMessage(helloMessage()));
    wrong.socket.write(encodeMessage(helloMessage({ codecs: ["opus"], token: "wrong" })));
    await waitFor(() => missing.lines.some((line) => line.includes("unauthorized")) && wrong.lines.some((line) => line.includes("unauthorized")));
    expect(missing.lines.some((line) => line.includes('"ready"'))).toBe(false);
    expect(wrong.lines.some((line) => line.includes('"ready"'))).toBe(false);

    const result = await runClient({
      host: "127.0.0.1",
      port: server.port,
      source: sineSource(1),
      authToken: "secret",
    });
    expect(result.code).toBe(0);
  } finally {
    missing.socket.destroy();
    wrong.socket.destroy();
    await server.stop();
  }
});

test("hello rejects a client without a common codec", async () => {
  const server = await startServer({ bind: "127.0.0.1", port: 0 });
  const control = await openRawControl(server.port);
  try {
    control.socket.write(encodeMessage(helloMessage({ codecs: ["aac"] })));
    await waitFor(() => control.lines.some((line) => line.includes("unsupported_codec")));
  } finally {
    control.socket.destroy();
    await server.stop();
  }
});

test("a semantic invalid offer does not abort the active session", async () => {
  const aborts: number[] = [];
  const server = await startServer({
    bind: "127.0.0.1",
    port: 0,
    createMedia: () => stubMedia({
      negotiate: async () => "answer",
      abort() {
        aborts.push(1);
      },
    }),
  });
  const control = await openControl(server.port);
  try {
    control.socket.write(encodeMessage(offer(1)));
    await waitFor(() => control.lines.some((line) => line.includes('"active"')));
    control.socket.write(encodeMessage({ ...offer(2), sdp: "" }));
    await waitFor(() => control.lines.some((line) => line.includes("invalid_offer")));
    const error = control.lines.map((line) => JSON.parse(line) as { code?: string; sessionId?: string; offerId?: string }).find((line) => line.code === "invalid_offer");
    expect(error).toMatchObject({ sessionId: offer(2).sessionId, offerId: offer(2).offerId });
    expect(server.engine.activeId).toBe(offer(1).sessionId);
    expect(aborts).toEqual([]);
  } finally {
    control.socket.destroy();
    await server.stop();
  }
});

test("a fatal TCP frame prevents later frames in the same chunk", async () => {
  const writes: number[] = [];
  let created = 0;
  const volume = createVolume({
    read: async () => 10,
    write: async (level) => {
      writes.push(level);
    },
  });
  const server = await startServer({
    bind: "127.0.0.1",
    port: 0,
    volume,
    createMedia: () => {
      created += 1;
      throw new Error("must not allocate");
    },
  });
  const control = await openRawControl(server.port);
  const closed = new Promise<void>((resolve) => control.socket.once("close", () => resolve()));
  try {
    control.socket.write(Buffer.concat([
      Buffer.from("not json\n"),
      encodeMessage({ v: 1, type: "volume", level: 40, seq: 1 }),
      encodeMessage(offer(1)),
    ]));
    await waitFor(() => control.lines.some((line) => line.includes("invalid_message")));
    await closed;
    expect(writes).toEqual([]);
    expect(created).toBe(0);
  } finally {
    control.socket.destroy();
    await server.stop();
  }
});

test("TCP does not wait for a deferred volume write before a later offer", async () => {
  const setting = deferred<void>();
  const calls: string[] = [];
  const volume = createVolume({
    read: async () => 10,
    write: async (level) => {
      calls.push(`volume:${level}`);
      await setting.promise;
    },
  });
  const server = await startServer({
    bind: "127.0.0.1",
    port: 0,
    volume,
    createMedia: () => {
      calls.push("offer");
      return stubMedia();
    },
  });
  const control = await openControl(server.port);
  try {
    control.socket.write(Buffer.concat([
      encodeMessage({ v: 1, type: "volume", level: 40, seq: 1 }),
      encodeMessage(offer(1)),
    ]));
    await waitFor(() => calls.includes("volume:40"));
    await waitFor(() => calls.includes("offer"));
    expect(calls).toContain("volume:40");
    expect(calls).toContain("offer");
    expect(control.lines.some((line) => line.includes("invalid_offer"))).toBe(false);
  } finally {
    setting.resolve();
    control.socket.destroy();
    await server.stop();
  }
});

test("TCP offer deadline is satisfied while a volume write is pending", async () => {
  const setting = deferred<void>();
  const calls: string[] = [];
  const volume = createVolume({
    read: async () => 10,
    write: async (level) => {
      calls.push(`volume:${level}`);
      await setting.promise;
    },
  });
  const server = await startServer({
    bind: "127.0.0.1",
    port: 0,
    offerTimeoutMs: 100,
    volume,
    createMedia: () => {
      calls.push("offer");
      return stubMedia();
    },
  });
  const control = await openControl(server.port);
  try {
    control.socket.write(Buffer.concat([
      encodeMessage({ v: 1, type: "volume", level: 40, seq: 1 }),
      encodeMessage(offer(1)),
    ]));
    await waitFor(() => calls.includes("offer"));
    await sleep(150);
    expect(control.lines.some((line) => line.includes("invalid_offer"))).toBe(false);
    expect(control.socket.destroyed).toBe(false);
    expect(calls).toContain("volume:40");
    expect(calls).toContain("offer");
  } finally {
    setting.resolve();
    control.socket.destroy();
    await server.stop();
  }
});

test("TCP coalesces a volume flood and does not block a later offer", async () => {
  const writes: number[] = [];
  let offered = 0;
  const volume = createVolume({
    read: async () => 10,
    write: async (level) => {
      writes.push(level);
    },
    burstDelayMs: 10,
  });
  const baseSet = volume.set;
  let setRequested = 0;
  volume.set = (level, origin, seq) => {
    setRequested += 1;
    return baseSet(level, origin, seq);
  };
  const server = await startServer({
    bind: "127.0.0.1",
    port: 0,
    volume,
    createMedia: () => {
      offered += 1;
      return stubMedia();
    },
  });
  const control = await openControl(server.port);
  try {
    const messages: Buffer[] = [];
    for (let level = 1; level <= 150; level += 1) {
      messages.push(encodeMessage({ v: 1, type: "volume", level, seq: level }));
    }
    messages.push(encodeMessage(offer(1)));
    control.socket.write(Buffer.concat(messages));

    await waitFor(() => offered === 1);
    await waitFor(() => writes.at(-1) === 150);
    expect(setRequested).toBeLessThanOrEqual(2);
    expect(writes.length).toBeLessThanOrEqual(2);
    expect(writes.at(-1)).toBe(150);
    await sleep(30);
    expect(writes.length).toBeLessThanOrEqual(2);
  } finally {
    control.socket.destroy();
    await server.stop();
  }
});

test("WebSocket status waits for ready and supports status-only clients", async () => {
  const status = createStatus({
    volume: createVolume({ read: async () => 33, write: async () => {} }),
  });
  status.push("private log");
  const server = await startStatusServer({ bind: "127.0.0.1", port: 0, status });
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
  const frames: string[] = [];
  ws.addEventListener("message", (event) => frames.push(String(event.data)));
  try {
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", () => reject(new Error("websocket failed")), { once: true });
    });
    await sleep(30);
    expect(frames).toEqual([]);
    ws.send(JSON.stringify(helloMessage({ codecs: [] })));
    await waitFor(() => frames.some((frame) => frame.includes('"ready"')));
    const readyIndex = frames.findIndex((frame) => frame.includes('"ready"'));
    expect(frames[readyIndex + 1]).toContain('"snapshot"');
    expect(frames[readyIndex + 1]).toContain("private log");
    expect(frames[readyIndex + 1]).toContain('"level":33');
  } finally {
    ws.close();
    await server.close();
  }
});

test("a fatal server error during casting reaches the client reason", async () => {
  const server = await startServer({
    bind: "127.0.0.1",
    port: 0,
    createPlayback: () => ({
      aborted: false,
      write() {
        throw new Error("RTP idle timeout");
      },
      finish: async () => {},
      abort() {},
    }),
  });
  try {
    const result = await runClient({
      host: "127.0.0.1",
      port: server.port,
      source: sineSource(null),
    });
    expect(result.code).toBe(1);
    expect(result.reason).toBe("RTP idle timeout");
  } finally {
    await server.stop();
  }
});

test("HTTP volume mutations require Bearer and GET cannot mutate", async () => {
  const writes: number[] = [];
  let current = 10;
  const status = createStatus({
    authToken: "secret",
    volume: createVolume({
      read: async () => current,
      write: async (level) => {
        writes.push(level);
        current = level;
      },
    }),
  });
  const post = (level: number, authorization?: string) => status.app.request("/volume", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(authorization ? { authorization } : {}),
    },
    body: JSON.stringify({ level }),
  });
  expect((await post(20)).status).toBe(401);
  expect((await post(20, "Bearer wrong")).status).toBe(401);
  expect(writes).toEqual([]);
  expect((await post(20, "Bearer secret")).status).toBe(200);
  expect(writes).toEqual([20]);
  expect((await status.app.request("/volume?level=30")).status).toBe(405);
  expect((await status.app.request("/volume/30")).status).toBe(405);
  expect(writes).toEqual([20]);
  expect(await (await status.app.request("/volume")).json()).toEqual({ v: 1, type: "volume", level: 20, revision: 1 });
});
