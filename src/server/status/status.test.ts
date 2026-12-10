import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { describe, expect, test } from "vitest";
import { PCM_FORMAT } from "../../shared/constants.ts";
import { MAX_OUTBOUND_BYTES } from "../../shared/protocol.ts";
import { sleep } from "../../shared/sleep.ts";
import type { EosMessage, OfferMessage } from "../../shared/messages.ts";
import { deferred, waitFor, helloMessage } from "../../test/fixtures.ts";
import { createVolume } from "../volume.ts";
import { createStatus, formatStatus, startStatusServer, statusHttpUrls, type StatusEngine } from "./index.ts";
import { registerStaticRoutes } from "./static-routes.ts";
import { closeWebSocket, createHub, watchWebSocketClose } from "./ws.ts";

const ids = {
  sessionId: "00000000-0000-4000-8000-000000000001",
  offerId: "10000000-0000-4000-8000-000000000002",
};

function offer(sdp: string): OfferMessage {
  return { v: 1, type: "offer", ...ids, codec: "opus", format: PCM_FORMAT, opus: { profile: "20-280" }, sdp };
}

test("status snapshots and live lines stay within the message limit", () => {
  const hub = createHub();
  const frames: string[] = [];
  const socket = {
    readyState: 1,
    bufferedAmount: 0,
    send(data: string) {
      frames.push(data);
    },
    close() {},
  };
  hub.push("x".repeat(70_000));
  hub.add(socket);
  hub.push("y".repeat(70_000));
  expect(frames).toHaveLength(2);
  expect(frames.every((frame) => Buffer.byteLength(frame, "utf8") <= 65_536)).toBe(true);
  expect(JSON.parse(frames[0]!).type).toBe("snapshot");
  expect(JSON.parse(frames[1]!).type).toBe("line");
});

test("status terminates a slow client instead of buffering beyond 1 MiB", () => {
  const hub = createHub();
  const frames: string[] = [];
  let terminated = 0;
  const raw = {
    bufferedAmount: MAX_OUTBOUND_BYTES,
    terminate() {
      terminated += 1;
    },
  };
  const socket = {
    send(data: string) {
      frames.push(data);
    },
    close() {
      throw new Error("expected terminate");
    },
    raw,
  };
  hub.add(socket);
  expect(terminated).toBe(1);
  expect(frames.map((frame) => JSON.parse(frame) as { code?: string })).toEqual([
    expect.objectContaining({ code: "congestion" }),
  ]);
  hub.push("not queued");
  hub.volume(20, 1);
  expect(frames).toHaveLength(1);
  expect(terminated).toBe(1);
});

test("local WebSocket close notifies cleanup synchronously and only once", () => {
  const events: string[] = [];
  const socket = {
    send() {},
    close() {
      events.push("transport");
    },
  };
  const unwatch = watchWebSocketClose(socket, () => events.push("cleanup"));

  closeWebSocket(socket);
  closeWebSocket(socket);
  unwatch();

  expect(events).toEqual(["cleanup", "transport", "transport"]);
});

describe("status page", () => {
  test("serves FLAC browser assets and the WASM MIME type", async () => {
    const status = createStatus();
    const wasm = await status.app.request("/libflac.min.wasm.wasm");
    expect(wasm.status).toBe(200);
    expect(wasm.headers.get("content-type")).toBe("application/wasm");
    const worker = await status.app.request("/flac-worker.js");
    expect(worker.status).toBe(200);
    expect(await worker.text()).toContain("libflac.min.wasm.js");
    const worklet = await status.app.request("/pcm-worklet.js");
    expect(worklet.status).toBe(200);
  });

  test("streams a large APK and remains usable after a client cancels", async () => {
    const directory = mkdtempSync(join(tmpdir(), "solocast-apk-"));
    const app = new Hono();
    registerStaticRoutes(app, directory);
    const server = await startStatusServer({
      bind: "127.0.0.1",
      port: 0,
      status: { app, push() {}, dropClients() {} },
    });
    const url = `http://127.0.0.1:${server.port}/app-release.apk`;
    try {
      const missing = await fetch(url);
      expect(missing.status).toBe(404);
      expect(await missing.json()).toMatchObject({ code: "apk_unavailable", message: "apk not found" });

      const payload = Buffer.alloc(8 * 1024 * 1024, 0xa5);
      writeFileSync(join(directory, "app-release.apk"), payload);

      const interrupted = await fetch(url);
      expect(interrupted.status).toBe(200);
      const reader = interrupted.body!.getReader();
      const first = await reader.read();
      expect(first.done).toBe(false);
      expect(first.value?.byteLength).toBeGreaterThan(0);
      await reader.cancel();

      const response = await fetch(url);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("application/vnd.android.package-archive");
      expect(response.headers.get("content-disposition")).toBe('attachment; filename="app-release.apk"');
      expect(response.headers.get("content-length")).toBe(String(payload.length));
      expect(Buffer.from(await response.arrayBuffer()).equals(payload)).toBe(true);
    } finally {
      await server.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("returns HTML that points at /ws and does not embed log text", async () => {
    const status = createStatus();
    status.push("session connected 127.0.0.1");
    const response = await status.app.request("/");
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("<title>solocast</title>");
    expect(html).toContain("/index.js");
    expect(html).toContain("bindPage");
    expect(html).not.toContain("session connected 127.0.0.1");
    expect(html).toContain('href="/page.css"');
    expect(html).toContain('href="/solocast"');
    expect(html).toContain('aria-label="Linux amd64"');
    expect(html.match(/btn-circle/g) ?? []).toHaveLength(3);
    expect(html.match(/width="22" height="22"/g) ?? []).toHaveLength(3);
    expect(html).toContain('href="/favicon.ico"');
    expect(html).toContain('href="/favicon.svg"');
    expect((await status.app.request("/favicon.ico")).status).toBe(200);
    expect((await status.app.request("/favicon.svg")).status).toBe(200);
    expect(html).not.toContain("<style>");
    expect(html).toContain('id="cast"');
    expect(html).not.toContain('id="cast-mic"');
    expect(html).not.toContain("userAgent");
    expect(html).not.toContain("getVideoTracks");
    expect(html).toContain('type="range"');
    expect(html).toContain("disabled");
    expect(html).not.toContain('type="submit"');
    expect(html).not.toContain("innerHTML");
    expect(html).not.toContain("localhost:8080");
    const page = await status.app.request("/index.js");
    expect(page.status).toBe(200);
    const js = await page.text();
    expect(js).toContain("/ws");
    expect(js).toContain("location.host");
    expect(js).toContain("textContent");
    expect(js).toContain("getUserMedia");
    expect(js).toContain("Monitor of");
    expect(js).toContain("stereo mix");
    expect(js).toContain("vb-audio");
    expect(js).toContain("OverconstrainedError");
    expect(js).toContain("getDisplayMedia");
    expect(js).toContain("systemAudio");
    expect(js).toContain("monitorTypeSurfaces");
    expect(js).toContain("reverse()");
    expect(js).toContain("unshift");
    expect(js).not.toContain("innerHTML");
    expect(js).not.toContain("userAgent");
    expect(js).not.toContain("getVideoTracks");
    expect(js).not.toContain("localhost:8080");
    expect((await status.app.request("/page.css")).status).toBe(200);
    expect((await status.app.request("/missing")).status).toBe(404);
  });

  test("stamps a status line and lists lan http urls", () => {
    const now = new Date(2026, 9, 18, 4, 41, 25, 212);
    expect(formatStatus("session connected 127.0.0.1", now)).toBe(
      "04:41:25.212 session connected 127.0.0.1",
    );
    const interfaces = {
      lo: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
      eth0: [{ address: "192.168.1.20", family: "IPv4", internal: false }],
      link: [{ address: "169.254.1.1", family: "IPv4", internal: false }],
    };
    expect(statusHttpUrls("0.0.0.0", 8080, interfaces)).toBe("http://192.168.1.20:8080");
    expect(statusHttpUrls("192.168.1.20", 8080, interfaces)).toBe("http://192.168.1.20:8080");
    expect(statusHttpUrls("127.0.0.1", 8080, interfaces)).toBe("");
  });

  test("pushes the exact line to a connected browser", async () => {
    const status = createStatus();
    status.push("listening 0.0.0.0:47000");
    const server = await startStatusServer({ bind: "127.0.0.1", port: 0, status });
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
    const frames = readFrames(ws);
    try {
      await frames.ready;
      expect(await frames.next()).toEqual({
        type: "snapshot",
        lines: ["listening 0.0.0.0:47000"],
      });
      status.push("session connected 127.0.0.1");
      expect(await frames.next()).toEqual({
        type: "line",
        text: "session connected 127.0.0.1",
      });
    } finally {
      frames.stop();
      ws.close();
      await server.close();
    }
  });

  test("keeps the newest 50 lines", async () => {
    const status = createStatus();
    for (let i = 0; i < 51; i += 1) {
      status.push(`line ${i}`);
    }
    const server = await startStatusServer({ bind: "127.0.0.1", port: 0, status });
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
    const frames = readFrames(ws);
    try {
      await frames.ready;
      expect(await frames.next()).toEqual({
        type: "snapshot",
        lines: Array.from({ length: 50 }, (_, i) => `line ${i + 1}`),
      });
    } finally {
      frames.stop();
      ws.close();
      await server.close();
    }
  });
});

describe("volume", () => {
  test("publishes the sink volume read at startup", async () => {
    const volume = createVolume({
      read: async () => 33,
      write: async () => undefined,
    });
    const status = createStatus({ volume });
    const server = await startStatusServer({ bind: "127.0.0.1", port: 0, status });
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
    const frames = readFrames(ws);
    try {
      await frames.ready;
      const first = await frames.next();
      if (
        first &&
        typeof first === "object" &&
        (first as { type?: unknown }).type === "volume"
      ) {
        expect(first).toEqual({ v: 1, type: "volume", level: 33, revision: 0 });
        expect(await frames.next()).toEqual({ type: "snapshot", lines: [], level: 33, revision: 0 });
      } else {
        expect(first).toEqual({ type: "snapshot", lines: [], level: 33, revision: 0 });
      }
    } finally {
      frames.stop();
      ws.close();
      await server.close();
    }
  });

  test("a completed set wins over a late startup read", async () => {
    let release: (level: number) => void = () => undefined;
    const volume = createVolume({
      read: () =>
        new Promise<number>((resolve) => {
          release = resolve;
        }),
      write: async () => undefined,
    });
    const status = createStatus({ volume });
    await Promise.resolve();
    const setting = volume.set(40);
    release(15);
    await setting;
    const server = await startStatusServer({ bind: "127.0.0.1", port: 0, status });
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
    const frames = readFrames(ws);
    try {
      await frames.ready;
      const first = await frames.next();
      const level =
        first && typeof first === "object" && (first as { type?: unknown }).type === "volume"
          ? (await frames.next() as { level?: number }).level
          : (first as { level?: number }).level;
      expect(level).toBe(40);
    } finally {
      frames.stop();
      ws.close();
      await server.close();
    }
  });

  test("reads and sets the sink from url and websocket", async () => {
    const writes: number[] = [];
    let current = 15;
    const volume = createVolume({
      read: async () => current,
      write: async (level) => {
        writes.push(level);
        current = level;
      },
    });
    const status = createStatus({ volume });
    expect(await (await status.app.request("/volume")).json()).toEqual({
      v: 1,
      type: "volume",
      level: 15,
      revision: 0,
    });
    expect(
      await (
        await status.app.request("/volume", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ level: 40 }),
        })
      ).json(),
    ).toEqual({
      v: 1,
      type: "volume",
      level: 40,
      revision: 1,
    });
    expect(
      await (
        await status.app.request("/volume", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ level: 20 }),
        })
      ).json(),
    ).toEqual({
      v: 1,
      type: "volume",
      level: 20,
      revision: 2,
    });
    expect(
      await (
        await status.app.request("/volume", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ level: 7 }),
        })
      ).json(),
    ).toEqual({ v: 1, type: "volume", level: 7, revision: 3 });
    expect(writes).toEqual([40, 20, 7]);
    const bad = await status.app.request("/volume", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ level: 151 }),
    });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ v: 1, type: "error", code: "invalid_volume", fatal: false, message: "invalid volume" });
    const failing = createStatus({
      volume: createVolume({
        read: async () => 10,
        write: async () => {
          throw new Error("wpctl failed");
        },
      }),
    });
    const down = await failing.app.request("/volume", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ level: 3 }),
    });
    expect(down.status).toBe(503);
    const server = await startStatusServer({ bind: "127.0.0.1", port: 0, status });
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
    const frames = readFrames(ws);
    try {
      await frames.ready;
      expect(await frames.next()).toEqual({
        type: "snapshot",
        lines: [],
        level: 7,
        revision: 3,
      });
      expect(await (await status.app.request("/volume", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ level: 150 }),
      })).json()).toEqual({
        v: 1,
        type: "volume",
        level: 150,
        revision: 4,
      });
      expect(writes).toEqual([40, 20, 7, 150]);
      expect(await frames.next()).toEqual({ v: 1, type: "volume", level: 150, revision: 4 });
      ws.send(JSON.stringify({ v: 1, type: "volume", level: 9, seq: 1 }));
      await waitFor(() => writes.at(-1) === 9);
      expect(writes).toEqual([40, 20, 7, 150, 9]);
    } finally {
      frames.stop();
      ws.close();
      await server.close();
    }
  });

  test("broadcasts websocket volume state and ACKs the sender", async () => {
    const writes: number[] = [];
    const volume = createVolume({
      read: async () => 10,
      write: async (level) => {
        writes.push(level);
      },
    });
    const status = createStatus({ volume });
    const server = await startStatusServer({ bind: "127.0.0.1", port: 0, status });
    const sender = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
    const receiver = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
    const senderFrames = readFrames(sender);
    const receiverFrames = readFrames(receiver);
    try {
      await Promise.all([senderFrames.ready, receiverFrames.ready]);
      expect(await senderFrames.next()).toEqual({ type: "snapshot", lines: [], level: 10, revision: 0 });
      expect(await receiverFrames.next()).toEqual({ type: "snapshot", lines: [], level: 10, revision: 0 });

      sender.send(JSON.stringify({ v: 1, type: "volume", level: 40, seq: 1 }));
      expect(await senderFrames.next()).toEqual({ v: 1, type: "volume", level: 40, revision: 1, ack: 1 });
      expect(await receiverFrames.next()).toEqual({ v: 1, type: "volume", level: 40, revision: 1 });
      await waitFor(() => writes.at(-1) === 40);

      const response = await status.app.request("/volume", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ level: 50 }),
      });
      expect(response.status).toBe(200);
      expect(await senderFrames.next()).toEqual({ v: 1, type: "volume", level: 50, revision: 2 });
      expect(await receiverFrames.next()).toEqual({ v: 1, type: "volume", level: 50, revision: 2 });
      expect(writes).toEqual([40, 50]);
    } finally {
      senderFrames.stop();
      receiverFrames.stop();
      sender.close();
      receiver.close();
      await server.close();
    }
  });
});

describe("cast", () => {
  test("routes an offer and eos frame through the engine", async () => {
    const offers: OfferMessage[] = [];
    const peers: Array<{ remoteAddress: string | undefined }> = [];
    const eos: EosMessage[] = [];
    const engine: StatusEngine = {
      offer: (peer, message) => {
        offers.push(message);
        peers.push(peer as typeof peer & { remoteAddress: string | undefined });
      },
      noteEos: (peer, message) => {
        eos.push(message);
        peers.push(peer as typeof peer & { remoteAddress: string | undefined });
      },
      drop: () => {},
    };
    const status = createStatus({ engine });
    const server = await startStatusServer({ bind: "127.0.0.1", port: 0, status });
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
    const frames = readFrames(ws);
    try {
      await frames.ready;
      await frames.next(); // snapshot
      ws.send(JSON.stringify(offer("v=0\r\n")));
      await waitFor(() => offers.length === 1);
      expect(offers.map((message) => message.sdp)).toEqual(["v=0\r\n"]);
      expect(peers[0]?.remoteAddress).toBe("127.0.0.1");
      ws.send(JSON.stringify(offer("v=0\r\nnext")));
      await waitFor(() => offers.length === 2);
      expect(peers[1]).toBe(peers[0]);
      expect(peers[1]?.remoteAddress).toBe("127.0.0.1");
      ws.send(JSON.stringify({ v: 1, type: "eos", ...ids, lastSeq: 42, lastTimestamp: 40_320 }));
      await waitFor(() => eos.length === 1);
      expect(eos.map((message) => message.lastSeq)).toEqual([42]);
      expect(peers[2]).toBe(peers[0]);
      expect(ws.readyState).toBe(WebSocket.OPEN);
    } finally {
      frames.stop();
      ws.close();
      await server.close();
    }
  });

  test("does not wait for a deferred volume write before later offer and eos frames", async () => {
    const setting = deferred<void>();
    const calls: string[] = [];
    const volume = createVolume({
      read: async () => 10,
      write: async (level) => {
        calls.push(`volume:${level}`);
        await setting.promise;
      },
    });
    const engine: StatusEngine = {
      offer: () => {
        calls.push("offer");
      },
      noteEos: () => {
        calls.push("eos");
      },
      drop: () => {},
    };
    const status = createStatus({ volume, engine });
    const server = await startStatusServer({ bind: "127.0.0.1", port: 0, status });
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
    const frames = readFrames(ws);
    try {
      await frames.ready;
      await frames.next(); // snapshot
      ws.send(JSON.stringify({ v: 1, type: "volume", level: 40, seq: 1 }));
      ws.send(JSON.stringify(offer("v=0\r\n")));
      ws.send(JSON.stringify({ v: 1, type: "eos", ...ids }));
      await waitFor(() => calls.includes("volume:40"));
      await waitFor(() => calls.length === 3);
      expect(calls).toEqual(["volume:40", "offer", "eos"]);
    } finally {
      setting.resolve();
      frames.stop();
      ws.close();
      await server.close();
    }
  });

  test("local close drops the peer while a volume write is pending", async () => {
    const setting = deferred<void>();
    const calls: string[] = [];
    let drops = 0;
    const volume = createVolume({
      read: async () => 10,
      write: async (level) => {
        calls.push(`volume:${level}`);
        await setting.promise;
      },
    });
    const engine: StatusEngine = {
      offer: () => {
        calls.push("offer");
      },
      noteEos: () => {},
      drop: () => {
        drops += 1;
      },
    };
    const status = createStatus({ volume, engine });
    const server = await startStatusServer({ bind: "127.0.0.1", port: 0, status });
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
    const frames = readFrames(ws);
    try {
      await frames.ready;
      await frames.next(); // snapshot
      ws.send(JSON.stringify({ v: 1, type: "volume", level: 40, seq: 1 }));
      await waitFor(() => calls.length === 1);

      const closing = server.close();
      setting.resolve();
      await closing;
      await sleep(30);

      expect(calls).toEqual(["volume:40"]);
      expect(drops).toBe(1);
    } finally {
      setting.resolve();
      frames.stop();
      ws.close();
      await server.close();
    }
  });

  test("coalesces a WebSocket volume flood", async () => {
    const writes: number[] = [];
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
    const status = createStatus({ volume });
    const server = await startStatusServer({ bind: "127.0.0.1", port: 0, status });
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
    const frames = readFrames(ws);
    try {
      await frames.ready;
      for (let level = 1; level <= 150; level += 1) {
        ws.send(JSON.stringify({ v: 1, type: "volume", level, seq: level }));
      }
      await waitFor(() => writes.at(-1) === 150);
      expect(setRequested).toBeLessThanOrEqual(2);
      expect(writes.length).toBeLessThanOrEqual(2);
      expect(writes.at(-1)).toBe(150);
      await sleep(30);
      expect(setRequested).toBeLessThanOrEqual(2);
      expect(writes.length).toBeLessThanOrEqual(2);
    } finally {
      frames.stop();
      ws.close();
      await server.close();
    }
  });

  test("ending a cast leaves the page socket open", async () => {
    const engine: StatusEngine = {
      offer: (peer, message) => {
        peer.send({ v: 1, type: "answer", sessionId: message.sessionId, offerId: message.offerId, codec: message.codec, sdp: "v=0\r\n" });
      },
      noteEos: (peer) => {
        peer.send({ v: 1, type: "finished", ...ids });
      },
      drop: () => {},
    };
    const status = createStatus({ engine });
    const server = await startStatusServer({ bind: "127.0.0.1", port: 0, status });
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
    const frames = readFrames(ws);
    try {
      await frames.ready;
      await frames.next();
      ws.send(JSON.stringify({ v: 1, type: "eos", ...ids }));
      expect(await frames.next()).toEqual({ v: 1, type: "finished", ...ids });
      expect(ws.readyState).toBe(WebSocket.OPEN);
    } finally {
      frames.stop();
      ws.close();
      await server.close();
    }
  });

  test("invalid JSON and an unknown type return structured errors", async () => {
    const status = createStatus({
      engine: {
        offer: () => {},
        noteEos: () => {},
        drop: () => {},
      },
    });
    const server = await startStatusServer({ bind: "127.0.0.1", port: 0, status });
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
    const frames = readFrames(ws);
    try {
      await frames.ready;
      await frames.next(); // snapshot
      ws.send("not json");
      expect(await frames.next()).toEqual({
        v: 1,
        type: "error",
        code: "invalid_message",
        fatal: true,
        message: "invalid message",
      });
      ws.send(JSON.stringify({ v: 1, type: "nope", ...ids }));
      expect(await frames.next()).toEqual({
        v: 1,
        type: "error",
        code: "invalid_message",
        fatal: true,
        message: "invalid message",
      });
      expect(ws.readyState).toBe(WebSocket.OPEN);
    } finally {
      frames.stop();
      ws.close();
      await server.close();
    }
  });

  test("invalid volume on /ws does not end the cast", async () => {
    const drops: string[] = [];
    const status = createStatus({
      volume: createVolume({
        read: async () => 10,
        write: async () => undefined,
      }),
      engine: {
        offer: () => {},
        noteEos: () => {},
        drop: () => {
          drops.push("drop");
        },
      },
    });
    const server = await startStatusServer({ bind: "127.0.0.1", port: 0, status });
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
    const frames = readFrames(ws);
    try {
      await frames.ready;
      await frames.next();
      ws.send(JSON.stringify({ v: 1, type: "volume", level: 151, seq: 1 }));
      expect(await frames.next()).toEqual({ v: 1, type: "error", code: "invalid_volume", fatal: false, message: "invalid volume" });
      expect(drops).toEqual([]);
      expect(ws.readyState).toBe(WebSocket.OPEN);
    } finally {
      frames.stop();
      ws.close();
      await server.close();
    }
  });
});

function readFrames(ws: WebSocket): { ready: Promise<void>; next(): Promise<unknown>; stop(): void } {
  const pending: string[] = [];
  const waiters = new Set<FrameWaiter>();
  let resolveReady!: () => void;
  let rejectReady!: (error: Error) => void;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  const onOpen = () => {
    ws.send(JSON.stringify(helloMessage()));
  };
  const onMessage = (event: MessageEvent) => {
    const data = typeof event.data === "string" ? event.data : String(event.data);
    try {
      const parsed = JSON.parse(data) as { type?: string };
      if (parsed.type === "ready") {
        resolveReady();
        return;
      }
    } catch {
      // Preserve the raw frame for the protocol error tests.
    }
    const waiter = waiters.values().next().value as FrameWaiter | undefined;
    if (waiter) {
      clearTimeout(waiter.timer);
      waiters.delete(waiter);
      waiter.resolve(data);
      return;
    }
    pending.push(data);
  };
  const onError = () => rejectReady(new Error("websocket failed"));
  ws.addEventListener("open", onOpen);
  ws.addEventListener("message", onMessage);
  ws.addEventListener("error", onError);
  return {
    ready,
    next() {
      const queued = pending.shift();
      if (queued !== undefined) {
        return Promise.resolve(JSON.parse(queued) as unknown);
      }
      return new Promise((resolve, reject) => {
        const waiter: FrameWaiter = {
          resolve(data) {
            resolve(JSON.parse(data) as unknown);
          },
          reject,
          timer: setTimeout(() => {
            waiters.delete(waiter);
            reject(new Error("websocket timeout"));
          }, 2_000),
        };
        waiters.add(waiter);
      });
    },
    stop() {
      for (const waiter of waiters) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error("websocket reader stopped"));
      }
      waiters.clear();
      ws.removeEventListener("open", onOpen);
      ws.removeEventListener("message", onMessage);
      ws.removeEventListener("error", onError);
    },
  };
}

type FrameWaiter = {
  resolve(data: string): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
};
