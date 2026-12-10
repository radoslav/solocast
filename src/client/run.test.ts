import { createServer, type Socket } from "node:net";
import { expect, test, vi } from "vitest";
import { runClient } from "./run.ts";
import { helloMessage, openRawControl, sineSource, waitFor } from "../test/fixtures.ts";
import { MAX_MESSAGE_BYTES } from "../shared/constants.ts";
import { encodeMessage } from "../shared/protocol.ts";
import { startServer } from "../server/listen.ts";

test("abort interrupts a client waiting for ready", async () => {
  const server = createServer();
  const sockets = new Set<Socket>();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("missing test port");
  }
  const controller = new AbortController();
  try {
    const result = runClient({
      host: "127.0.0.1",
      port: address.port,
      source: sineSource(null),
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 20);
    await expect(result).resolves.toMatchObject({ code: 0, reason: "quit" });
  } finally {
    controller.abort();
    for (const socket of sockets) {
      socket.destroy();
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("unknown and delayed nonfatal server messages do not interrupt the client", async () => {
  const server = createServer();
  const sockets = new Set<Socket>();
  let helloFeatures: string[] | undefined;
  let offerSdp: string | undefined;
  const volumes: Array<{ level: number; revision: number }> = [];
  const consoleErrors = vi.spyOn(console, "error").mockImplementation(() => undefined);
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    let pending = "";
    socket.on("data", (chunk: Buffer) => {
      pending += chunk.toString("utf8");
      while (pending.includes("\n")) {
        const index = pending.indexOf("\n");
        const line = pending.slice(0, index);
        pending = pending.slice(index + 1);
        const message = JSON.parse(line) as {
          type?: string;
          capabilities?: { opus?: { features?: string[] } };
          sdp?: string;
        };
        if (message.type === "hello") {
          helloFeatures = message.capabilities?.opus?.features;
          socket.write(`${JSON.stringify({ type: "future-status", value: true })}\n`);
          socket.write(encodeMessage({
            v: 1,
            type: "ready",
            capabilities: { codecs: ["opus"], opus: { profile: "20-280", features: ["fec"] } },
            maxMessageBytes: MAX_MESSAGE_BYTES,
          }));
          const legacyVolume = `${JSON.stringify({ v: 1, type: "volume", level: 52 })}\n`;
          socket.write(legacyVolume.slice(0, 8));
          setTimeout(() => {
            socket.write(`${legacyVolume.slice(8)}${legacyVolume}`);
            socket.write(encodeMessage({ v: 1, type: "volume", level: 41, revision: 0 }));
            socket.write(`${JSON.stringify({ v: 99, type: "future-control", sessionId: "invalid" })}\n`);
          }, 20);
        } else if (message.type === "offer") {
          offerSdp = message.sdp;
        }
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("missing test port");
  }
  const controller = new AbortController();
  const source = sineSource(null);
  const stopSource = source.stop.bind(source);
  let sourceStopped = false;
  source.stop = () => {
    sourceStopped = true;
    stopSource();
  };
  let running: ReturnType<typeof runClient> | undefined;
  try {
    running = runClient({
      host: "127.0.0.1",
      port: address.port,
      source,
      signal: controller.signal,
      nack: false,
      onVolume(update) {
        volumes.push(update);
      },
    });
    await waitFor(() => offerSdp !== undefined);
    await waitFor(() => volumes.length > 0);
    expect(sourceStopped).toBe(false);
    expect(volumes[0]).toMatchObject({ level: 41, revision: 0 });
    expect(consoleErrors.mock.calls.filter(([message]) => String(message).includes("invalid volume"))).toHaveLength(1);
    expect(helloFeatures).toEqual(["fec"]);
    expect(offerSdp).toMatch(/opus\/48000\/2/i);
    expect(offerSdp).not.toMatch(/^a=rtcp-fb:.*\bnack\b/im);
    controller.abort();
    await expect(running).resolves.toMatchObject({ code: 0, reason: "quit" });
  } finally {
    consoleErrors.mockRestore();
    controller.abort();
    if (running) {
      await running;
    }
    for (const socket of sockets) {
      socket.destroy();
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("fatal parser errors still stop the client", async () => {
  const server = createServer();
  const sockets = new Set<Socket>();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.once("data", () => {
      socket.write("not-json\n");
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("missing test port");
  }
  const controller = new AbortController();
  try {
    const running = runClient({
      host: "127.0.0.1",
      port: address.port,
      source: sineSource(null),
      signal: controller.signal,
    });
    await expect(running).resolves.toMatchObject({ code: 1, reason: "invalid message" });
  } finally {
    controller.abort();
    for (const socket of sockets) {
      socket.destroy();
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("unknown client messages still receive invalid_message", async () => {
  const server = await startServer({ bind: "127.0.0.1", port: 0 });
  const control = await openRawControl(server.port);
  try {
    control.socket.write(encodeMessage(helloMessage({ codecs: ["opus"] })));
    await waitFor(() => control.lines.some((line) => line.includes('"ready"')));
    control.socket.write(`${JSON.stringify({
      v: 1,
      type: "future-client",
      sessionId: "00000000-0000-4000-8000-000000000001",
      offerId: "10000000-0000-4000-8000-000000000002",
    })}\n`);
    await waitFor(() => control.lines.some((line) => line.includes("invalid_message")));
    const error = control.lines
      .map((line) => JSON.parse(line) as { code?: string; fatal?: boolean; message?: string })
      .find((line) => line.code === "invalid_message");
    expect(error).toMatchObject({ fatal: true, message: "invalid message" });
  } finally {
    control.socket.destroy();
    await server.stop();
  }
});

test("an already-aborted signal does not open a connection", async () => {
  const controller = new AbortController();
  controller.abort();
  await expect(runClient({
    host: "127.0.0.1",
    port: 1,
    source: sineSource(null),
    signal: controller.signal,
  })).resolves.toMatchObject({ code: 0, reason: "quit", framesSent: 0 });
});
