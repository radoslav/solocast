/// <reference lib="dom" />
import { afterEach, expect, test } from "vitest";
import { restoreGlobals, stubGlobal } from "./test-globals.ts";
import { decodeFlacFrame } from "../../shared/flac-channel.ts";
import { createFlacCapture } from "./flac-capture.ts";
import { FakeDataChannel } from "../../test/fake-data-channel.ts";
import type { FlacWorkerRequest, FlacWorkerResponse } from "./flac-worker.ts";
import { flush, waitFor } from "../../test/fixtures.ts";

class FakeWorker {
  static instances: FakeWorker[] = [];
  encodeCalls = 0;
  autoInit = true;
  holdEncode = false;
  private nextSample = 0;
  private held: Extract<FlacWorkerResponse, { type: "finished" }>["blocks"] = [];
  private listeners = new Map<string, Set<(event: unknown) => void>>();

  constructor(private events: string[]) {
    FakeWorker.instances.push(this);
  }

  postMessage(request: FlacWorkerRequest): void {
    this.events.push(`worker ${request.type}`);
    if (request.type === "abort") {
      return;
    }
    if (request.type === "init") {
      if (this.autoInit) {
        this.respond({
          id: request.id,
          type: "init",
          init: { type: "init", sampleIndex: 0n, sampleCount: 0, payload: new Uint8Array([1, 2, 3]) },
        });
      }
      return;
    }
    if (request.type === "encode") {
      if (this.holdEncode) {
        return;
      }
      const sampleCount = request.pcm.byteLength / 4;
      const block = {
        type: "audio" as const,
        sampleIndex: BigInt(this.nextSample),
        sampleCount,
        payload: new Uint8Array([4, 5, 6]),
      };
      this.nextSample += sampleCount;
      this.encodeCalls += 1;
      const blocks = this.encodeCalls === 1 ? [block] : [];
      if (blocks.length === 0) {
        this.held.push(block);
      }
      this.respond({ id: request.id, type: "encoded", blocks });
      return;
    }
    if (request.type === "finish") {
      const blocks = this.held;
      this.held = [];
      this.respond({ id: request.id, type: "finished", blocks, sampleIndex: BigInt(this.nextSample) });
    }
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    const set = this.listeners.get(type) ?? new Set();
    set.add(listener);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  failWorker(message: string): void {
    for (const listener of this.listeners.get("error") ?? []) {
      listener({ message, preventDefault() {} });
    }
  }

  terminate(): void {
    this.events.push("worker terminate");
  }

  private respond(response: FlacWorkerResponse): void {
    queueMicrotask(() => {
      for (const listener of this.listeners.get("message") ?? []) {
        listener({ data: response });
      }
    });
  }
}

class FakePort {
  onmessage: ((event: { data: unknown }) => void) | null = null;

  constructor(private node: FakeWorkletNode) {}

  postMessage(message: unknown): void {
    if ((message as { type?: string }).type === "flush") {
      queueMicrotask(() => {
        this.node.emitPcm(64);
        this.node.emit({ type: "flushed" });
      });
    }
  }

  close(): void {}
}

class FakeWorkletNode {
  static instances: FakeWorkletNode[] = [];
  readonly port = new FakePort(this);

  constructor(context: unknown) {
    this.events = (context as FakeContext).events;
    FakeWorkletNode.instances.push(this);
  }

  private events: string[];

  connect(): void {
    this.events.push("worklet connect");
  }

  disconnect(): void {
    this.events.push("worklet disconnect");
  }

  addEventListener(): void {}
  removeEventListener(): void {}

  emitPcm(sampleCount: number): void {
    this.emit({ type: "pcm", sampleCount, pcm: new ArrayBuffer(sampleCount * 4) });
  }

  emit(data: unknown): void {
    this.port.onmessage?.({ data });
  }
}

class FakeContext {
  state = "running";
  readonly sampleRate = 48_000;
  readonly destination = {};
  readonly audioWorklet = {
    addModule: async () => {
      this.events.push("add worklet");
    },
  };

  constructor(readonly events: string[]) {}

  createMediaStreamSource(): { connect: () => void; disconnect: () => void } {
    return {
      connect: () => this.events.push("source connect"),
      disconnect: () => this.events.push("source disconnect"),
    };
  }

  async resume(): Promise<void> {
    this.state = "running";
  }

  async close(): Promise<void> {
    this.state = "closed";
    this.events.push("context close");
  }
}

function setup(options: { holdEncode?: boolean; autoInit?: boolean; initTimeoutMs?: number; maxPendingPcmBytes?: number } = {}) {
  const events: string[] = [];
  const errors: Error[] = [];
  const sent: Uint8Array[] = [];
  const channel = Object.assign(new FakeDataChannel({
    onSend: (data) => {
      const bytes = data as Uint8Array;
      sent.push(bytes);
      events.push(`send ${decodeFlacFrame(bytes).type}`);
    },
  }), { sent });
  const context = new FakeContext(events);
  const worker = new FakeWorker(events);
  worker.autoInit = options.autoInit ?? true;
  worker.holdEncode = options.holdEncode ?? false;
  const stream = { getTracks: () => [{ stop: () => events.push("tracks stop") }] };
  const capture = createFlacCapture({
    stream,
    channel,
    onError: (error) => errors.push(error),
    maxPendingPcmBytes: options.maxPendingPcmBytes,
    initTimeoutMs: options.initTimeoutMs,
    contextFactory: () => context as unknown as AudioContext,
    workerFactory: () => worker as unknown as Worker,
  });
  return { capture, events, errors, channel, context, worker };
}

afterEach(() => {
  FakeWorker.instances = [];
  FakeWorkletNode.instances = [];
  restoreGlobals();
});

test("capture sends init, live/final FLAC and binary end before releasing resources", async () => {
  stubGlobal("AudioWorkletNode", FakeWorkletNode);
  const { capture, events, errors, channel, worker } = setup();
  await capture.prepare();
  expect(channel.sent).toHaveLength(0);
  expect(events).not.toContain("source connect");
  await capture.start();
  expect(decodeFlacFrame(channel.sent[0]!).type).toBe("init");
  const node = FakeWorkletNode.instances[0]!;
  node.emitPcm(128);
  await waitFor(() => channel.sent.length >= 2);

  await capture.finish();
  const frames = channel.sent.map(decodeFlacFrame);
  expect(frames.map((frame) => frame.type)).toEqual(["init", "audio", "audio", "end"]);
  expect(frames[1]).toMatchObject({ sampleIndex: 0n, sampleCount: 128 });
  expect(frames[2]).toMatchObject({ sampleIndex: 128n, sampleCount: 64 });
  expect(frames[3]).toMatchObject({ sampleIndex: 192n, sampleCount: 0 });
  expect(worker.encodeCalls).toBe(2);
  expect(events.indexOf("send end")).toBeLessThan(events.indexOf("worker terminate"));
  expect(events.indexOf("send end")).toBeLessThan(events.indexOf("tracks stop"));
  expect(events.indexOf("send end")).toBeLessThan(events.indexOf("context close"));
  expect(errors).toEqual([]);
});

test("abort terminates capture without worklet or encoder flushing", async () => {
  stubGlobal("AudioWorkletNode", FakeWorkletNode);
  const { capture, events, errors, channel } = setup();
  await capture.start();
  capture.abort();
  expect(channel.sent).toHaveLength(1);
  expect(events).toContain("worker terminate");
  expect(events).toContain("tracks stop");
  expect(events).not.toContain("worker finish");
  expect(events).not.toContain("send end");
  expect(errors).toEqual([]);
});

test("bounded pending PCM fails explicitly instead of dropping live audio", async () => {
  stubGlobal("AudioWorkletNode", FakeWorkletNode);
  const { capture, errors, worker } = setup({ holdEncode: true, maxPendingPcmBytes: 128 * 4 });
  await capture.start();
  const node = FakeWorkletNode.instances[0]!;
  node.emitPcm(128);
  node.emitPcm(128);
  expect(errors).toHaveLength(1);
  expect(errors[0]?.message).toMatch(/PCM queue congestion/);
  expect(worker.encodeCalls).toBe(0);
  await flush();
});

test("a channel close after end does not fail the final drain", async () => {
  stubGlobal("AudioWorkletNode", FakeWorkletNode);
  const { capture, channel, errors } = setup();
  await capture.start();
  channel.bufferedAmount = 100;
  const finishing = capture.finish();
  await waitFor(() => channel.sent.some((bytes) => decodeFlacFrame(bytes).type === "end"));
  channel.close();
  await finishing;
  expect(errors).toEqual([]);
});

test("worker errors abort pending FLAC initialization", async () => {
  stubGlobal("AudioWorkletNode", FakeWorkletNode);
  const { capture, worker, events, errors } = setup({ autoInit: false });
  const starting = capture.start();
  await Promise.resolve();
  worker.failWorker("WASM missing");
  await expect(starting).rejects.toThrow("WASM missing");
  expect(events).toContain("worker terminate");
  expect(errors[0]?.message).toBe("WASM missing");
});

test("a nonresponsive worker is aborted by the initialization timeout", async () => {
  stubGlobal("AudioWorkletNode", FakeWorkletNode);
  const { capture, events } = setup({ autoInit: false, initTimeoutMs: 1 });
  const starting = capture.start();
  await expect(starting).rejects.toThrow("FLAC initialization timeout");
  expect(events).toContain("worker terminate");
  expect(events).toContain("context close");
});
