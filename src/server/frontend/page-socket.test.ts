import { afterEach, expect, test } from "vitest";
import { CONNECT_TIMEOUT_MS } from "../../shared/constants.ts";
import { BrowserSignalingConnection, BROWSER_OPUS_FRAME_SIZES, type BrowserSignalingTimers } from "./page-socket.ts";
import { restoreGlobals, stubGlobal } from "./test-globals.ts";
import { fakeTimers } from "../../test/fixtures.ts";

class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 3;
  static readonly instances: FakeWebSocket[] = [];
  readonly sent: string[] = [];
  closeCalls = 0;
  readyState = FakeWebSocket.CONNECTING;
  private readonly listeners = new Map<string, Set<(event: unknown) => void>>();

  constructor(_url: string) {
    FakeWebSocket.instances.push(this);
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    const entries = this.listeners.get(type) ?? new Set<(event: unknown) => void>();
    entries.add(listener);
    this.listeners.set(type, entries);
  }

  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.closeCalls++;
    this.readyState = FakeWebSocket.CLOSED;
    this.emit("close", {});
  }

  remoteClose(): void {
    this.readyState = FakeWebSocket.CLOSED;
    this.emit("close", {});
  }

  listenerCount(type: string): number {
    return this.listeners.get(type)?.size ?? 0;
  }

  open(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.emit("open", {});
  }

  message(frame: unknown): void {
    this.emit("message", { data: typeof frame === "string" ? frame : JSON.stringify(frame) });
  }

  private emit(type: string, event: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event);
    }
  }
}

afterEach(() => {
  FakeWebSocket.instances.length = 0;
  restoreGlobals();
});

function ready(codecs = ["opus"], profile = "20-280") {
  return {
    v: 1,
    type: "ready",
    capabilities: { codecs, opus: { profile, features: ["nack"] } },
    maxMessageBytes: 65_536,
  };
}

function setup(timers?: BrowserSignalingTimers) {
  stubGlobal("WebSocket", FakeWebSocket);
  const readyCalls: string[] = [];
  const closeCalls: string[] = [];
  const closeErrors: Array<Error | undefined> = [];
  const frames: unknown[] = [];
  const connection = new BrowserSignalingConnection({
    url: "ws://test/ws",
    authToken: "secret",
    timers,
    onConnecting: () => readyCalls.push("connecting"),
    onReady: () => readyCalls.push("ready"),
    onClose: (error) => {
      closeCalls.push("close");
      closeErrors.push(error);
    },
    onFrame: (frame) => frames.push(frame),
  });
  return { connection, readyCalls, closeCalls, closeErrors, frames };
}

test("hello advertises [20, 10] by default and never 5 ms", async () => {
  expect(BROWSER_OPUS_FRAME_SIZES).toEqual([20, 10]);
  const { connection } = setup();
  const pending = connection.open();
  const socket = FakeWebSocket.instances[0]!;
  socket.open();
  expect(JSON.parse(socket.sent[0]!)).toMatchObject({
    capabilities: { opus: { frameSizes: [20, 10] } },
  });
  socket.message(ready(["opus"], "10-120"));
  await pending;
});

test("open sends hello but resolves only after ready", async () => {
  const { connection, readyCalls, frames } = setup();
  const first = connection.open();
  expect(connection.open()).toBe(first);
  const socket = FakeWebSocket.instances[0]!;
  socket.open();
  expect(JSON.parse(socket.sent[0]!)).toMatchObject({
    type: "hello",
    token: "secret",
    capabilities: { codecs: ["opus", "flac"], opus: { frameSizes: [20, 10] } },
  });
  connection.sendVolume(10, 1);
  expect(socket.sent).toHaveLength(1);
  let settled = false;
  void first.then(() => {
    settled = true;
  });
  await Promise.resolve();
  expect(settled).toBe(false);
  socket.message(ready());
  await first;
  expect(settled).toBe(true);
  expect(connection.acceptedCodecs).toEqual(["opus"]);
  expect(readyCalls).toEqual(["connecting", "ready"]);
  connection.sendVolume(10, 1);
  expect(JSON.parse(socket.sent.at(-1)!)).toEqual({ v: 1, type: "volume", level: 10, seq: 1 });
  socket.message({ type: "line", text: "one" });
  socket.message(ready());
  expect(frames).toEqual([{ type: "line", text: "one" }]);
  await expect(connection.open()).resolves.toBe(socket);
});

test("keeps the diagnostic Opus profile when only FLAC is accepted", async () => {
  const { connection } = setup();
  const pending = connection.open();
  const socket = FakeWebSocket.instances[0]!;
  socket.open();
  socket.message(ready(["flac"], "10-120"));
  await pending;
  expect(connection.acceptedCodecs).toEqual(["flac"]);
  expect(connection.opusProfile).toBe("10-120");
});

test("preserves code and profile from a pre-ready unsupported-profile error", async () => {
  const { connection, closeErrors } = setup();
  const pending = connection.open();
  const socket = FakeWebSocket.instances[0]!;
  socket.open();
  socket.message({
    v: 1,
    type: "error",
    code: "unsupported_profile",
    fatal: true,
    message: "unsupported",
    profile: "5-40",
  });
  await expect(pending).rejects.toThrow("unsupported");
  expect(closeErrors[0]).toMatchObject({ code: "unsupported_profile", profile: "5-40" });
});

test("a pre-ready error rejects and closes the connection", async () => {
  const { connection, closeCalls } = setup();
  const pending = connection.open();
  const socket = FakeWebSocket.instances[0]!;
  socket.open();
  socket.message({ v: 1, type: "error", code: "unauthorized", fatal: true, message: "unauthorized" });
  await expect(pending).rejects.toThrow("unauthorized");
  expect(socket.readyState).toBe(FakeWebSocket.CLOSED);
  expect(closeCalls).toEqual(["close"]);
});

test("a stale socket close does not tear down the current connection", async () => {
  const { connection, closeCalls } = setup();
  const first = connection.open();
  const old = FakeWebSocket.instances[0]!;
  old.open();
  old.message(ready());
  await first;
  old.close();
  expect(closeCalls).toEqual(["close"]);

  const second = connection.open();
  const current = FakeWebSocket.instances[1]!;
  current.open();
  current.message(ready(["opus", "flac"]));
  await second;
  old.close();
  expect(closeCalls).toEqual(["close"]);
  expect(connection.isOpen).toBe(true);
  expect(connection.acceptedCodecs).toEqual(["opus", "flac"]);
});

test("a never-connecting socket times out once and cleans up", async () => {
  const clock = fakeTimers();
  const { connection, readyCalls, closeCalls, frames } = setup(clock.timers);
  const pending = connection.open();
  expect(connection.open()).toBe(pending);
  const socket = FakeWebSocket.instances[0]!;
  let rejectionCount = 0;
  void pending.catch(() => {
    rejectionCount++;
  });
  expect(clock.pending.map((item) => item.ms)).toEqual([CONNECT_TIMEOUT_MS]);

  clock.fire(CONNECT_TIMEOUT_MS);
  await expect(pending).rejects.toThrow("connect timeout");
  clock.fire(CONNECT_TIMEOUT_MS);
  socket.remoteClose();
  await Promise.resolve();

  expect(rejectionCount).toBe(1);
  expect(socket.closeCalls).toBe(1);
  expect(readyCalls).toEqual(["connecting"]);
  expect(closeCalls).toEqual(["close"]);
  expect(frames).toEqual([]);
  expect(connection.isOpen).toBe(false);
  expect(clock.pending).toEqual([]);
  for (const type of ["open", "message", "close"]) {
    expect(socket.listenerCount(type)).toBe(0);
  }
});

test("websocket open does not reset the common ready deadline", async () => {
  const clock = fakeTimers();
  const { connection, readyCalls, closeCalls } = setup(clock.timers);
  const pending = connection.open();
  const socket = FakeWebSocket.instances[0]!;
  socket.open();
  expect(socket.sent).toHaveLength(1);
  expect(clock.pending.map((item) => item.ms)).toEqual([CONNECT_TIMEOUT_MS]);

  clock.fire(CONNECT_TIMEOUT_MS);
  await expect(pending).rejects.toThrow("connect timeout");
  expect(socket.closeCalls).toBe(1);
  expect(readyCalls).toEqual(["connecting"]);
  expect(closeCalls).toEqual(["close"]);
  expect(clock.pending).toEqual([]);
});

test("late events from a timed-out socket cannot revive or reject a replacement", async () => {
  const clock = fakeTimers();
  const { connection, readyCalls, closeCalls, frames } = setup(clock.timers);
  const first = connection.open();
  const old = FakeWebSocket.instances[0]!;
  clock.fire(CONNECT_TIMEOUT_MS);
  await expect(first).rejects.toThrow("connect timeout");

  const second = connection.open();
  const current = FakeWebSocket.instances[1]!;
  old.open();
  old.message(ready(["flac"]));
  old.message({ type: "line", text: "stale" });
  old.remoteClose();

  expect(current.readyState).toBe(FakeWebSocket.CONNECTING);
  expect(current.sent).toEqual([]);
  expect(readyCalls).toEqual(["connecting", "connecting"]);
  expect(closeCalls).toEqual(["close"]);
  expect(frames).toEqual([]);
  expect(connection.isOpen).toBe(false);

  current.open();
  current.message(ready(["opus"]));
  await expect(second).resolves.toBe(current);
  expect(connection.acceptedCodecs).toEqual(["opus"]);
  expect(readyCalls).toEqual(["connecting", "connecting", "ready"]);
  expect(closeCalls).toEqual(["close"]);
  current.remoteClose();
});

test("ready clears the connect timer and close retains only live listeners", async () => {
  const clock = fakeTimers();
  const { connection, readyCalls, closeCalls } = setup(clock.timers);
  const pending = connection.open();
  const socket = FakeWebSocket.instances[0]!;
  socket.open();
  expect(clock.pending).toHaveLength(1);
  socket.message(ready());
  await pending;

  expect(clock.pending).toEqual([]);
  expect(socket.listenerCount("open")).toBe(0);
  expect(socket.listenerCount("message")).toBe(1);
  expect(socket.listenerCount("close")).toBe(1);
  socket.open();
  socket.message(ready(["flac"]));
  expect(socket.sent).toHaveLength(1);
  expect(readyCalls).toEqual(["connecting", "ready"]);
  expect(connection.acceptedCodecs).toEqual(["opus"]);

  socket.remoteClose();
  clock.fire(CONNECT_TIMEOUT_MS);
  socket.remoteClose();
  expect(closeCalls).toEqual(["close"]);
  expect(socket.closeCalls).toBe(0);
  for (const type of ["open", "message", "close"]) {
    expect(socket.listenerCount(type)).toBe(0);
  }
});

test("a pre-ready close wins the timeout race without an extra close", async () => {
  const clock = fakeTimers();
  const { connection, readyCalls, closeCalls } = setup(clock.timers);
  const pending = connection.open();
  const socket = FakeWebSocket.instances[0]!;
  socket.open();
  socket.remoteClose();
  await expect(pending).rejects.toThrow("socket closed");
  clock.fire(CONNECT_TIMEOUT_MS);
  socket.remoteClose();

  expect(socket.closeCalls).toBe(0);
  expect(readyCalls).toEqual(["connecting"]);
  expect(closeCalls).toEqual(["close"]);
  expect(clock.pending).toEqual([]);
});

test("ready followed immediately by close resolves without later timeout rejection", async () => {
  const clock = fakeTimers();
  const { connection, readyCalls, closeCalls } = setup(clock.timers);
  const pending = connection.open();
  const socket = FakeWebSocket.instances[0]!;
  socket.open();
  socket.message(ready());
  socket.remoteClose();
  clock.fire(CONNECT_TIMEOUT_MS);

  await expect(pending).resolves.toBe(socket);
  expect(readyCalls).toEqual(["connecting", "ready"]);
  expect(closeCalls).toEqual(["close"]);
  expect(connection.isOpen).toBe(false);
  expect(socket.closeCalls).toBe(0);
  expect(clock.pending).toEqual([]);
});
