import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { bindPage, opusErrorStatus, unsupportedOpusFrame } from "./index.ts";
import { flush } from "../../test/fixtures.ts";

class FakeElement {
  textContent = "";
  value = "";
  disabled = false;
  private readonly listeners = new Map<string, Array<() => void>>();
  readonly classList = {
    toggle: (_name: string, _force: boolean) => undefined,
  };

  addEventListener(type: string, listener: () => void): void {
    const listeners = this.listeners.get(type) ?? [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  removeAttribute(_name: string): void {}

  dispatch(type: string): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener();
    }
  }
}

class FakeDocument {
  private readonly elements = new Map<string, FakeElement>();

  constructor() {
    for (const id of ["log", "level", "set", "status", "status-loading", "status-progress", "cast", "codec"]) {
      this.elements.set(id, new FakeElement());
    }
    this.elements.get("codec")!.value = "opus";
  }

  getElementById(id: string): FakeElement | null {
    return this.elements.get(id) ?? null;
  }

  get status(): string {
    return this.elements.get("status")!.textContent;
  }

  get codec(): FakeElement {
    return this.elements.get("codec")!;
  }

  get level(): FakeElement {
    return this.elements.get("level")!;
  }

  get set(): FakeElement {
    return this.elements.get("set")!;
  }

  get cast(): FakeElement {
    return this.elements.get("cast")!;
  }
}

class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: FakeWebSocket[] = [];
  readyState = FakeWebSocket.CONNECTING;
  readonly sent: string[] = [];
  private readonly listeners = new Map<string, Array<(event?: unknown) => void>>();

  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this);
  }

  addEventListener(type: string, listener: (event?: unknown) => void): void {
    const listeners = this.listeners.get(type) ?? [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  removeEventListener(type: string, listener: (event?: unknown) => void): void {
    const listeners = this.listeners.get(type) ?? [];
    this.listeners.set(type, listeners.filter((item) => item !== listener));
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = FakeWebSocket.CLOSED;
    this.emit("close");
  }

  open(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.emit("open");
  }

  message(data: unknown): void {
    this.emit("message", { data: typeof data === "string" ? data : JSON.stringify(data) });
  }

  private emit(type: string, event?: unknown): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) {
      listener(event);
    }
  }
}

function ready(codecs: string[], profile: string) {
  return {
    v: 1,
    type: "ready",
    capabilities: { codecs, opus: { profile, features: ["nack"] } },
    maxMessageBytes: 65_536,
  };
}

function snapshot(level: number, revision: number) {
  return { type: "snapshot", lines: [], level, revision };
}

function sentVolumes(socket: FakeWebSocket): Array<{ v: number; type: string; level: number; seq: number }> {
  return socket.sent
    .map((data) => JSON.parse(data) as { type?: string })
    .filter((frame) => frame.type === "volume") as Array<{ v: number; type: string; level: number; seq: number }>;
}

function localLevel(doc: FakeDocument, level: number, commit = true): void {
  doc.set.value = String(level);
  doc.set.dispatch("input");
  if (commit) {
    doc.set.dispatch("change");
  }
}

describe("browser Opus frame status", () => {
  const globalNames = ["location", "history", "navigator", "RTCPeerConnection", "WebSocket"] as const;
  let savedDescriptors: Record<string, PropertyDescriptor | undefined> = {};

  function defineGlobal(name: string, value: unknown): void {
    Object.defineProperty(globalThis, name, {
      configurable: true,
      enumerable: true,
      writable: true,
      value,
    });
  }

  beforeEach(() => {
    FakeWebSocket.instances = [];
    savedDescriptors = Object.fromEntries(globalNames.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
    defineGlobal("location", { protocol: "http:", host: "localhost", href: "http://localhost/index.html" });
    defineGlobal("history", { replaceState: () => undefined });
    defineGlobal("navigator", { mediaDevices: undefined });
    defineGlobal("RTCPeerConnection", class {});
    defineGlobal("WebSocket", FakeWebSocket);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    for (const socket of FakeWebSocket.instances) {
      socket.close();
    }
    for (const name of globalNames) {
      const descriptor = savedDescriptors[name];
      if (descriptor === undefined) {
        delete (globalThis as Record<string, unknown>)[name];
      } else {
        Object.defineProperty(globalThis, name, descriptor);
      }
    }
  });

  test("maps only unsupported frame sizes to the exact status text", () => {
    expect(unsupportedOpusFrame("20-240")).toBeUndefined();
    expect(unsupportedOpusFrame("10-120")).toBeUndefined();
    expect(unsupportedOpusFrame("5-40")).toBe("5 ms opus frame not supported");
    expect(unsupportedOpusFrame("unknown")).toBeUndefined();
    expect(opusErrorStatus({ code: "unsupported_profile", profile: "5-40" })).toBe("5 ms opus frame not supported");
    expect(opusErrorStatus({ code: "invalid_media", profile: "10-120" })).toBe("10 ms opus frame not supported");
    expect(opusErrorStatus({ code: "invalid_media" }, "10-120")).toBe("10 ms opus frame not supported");
    expect(opusErrorStatus({ code: "invalid_media" }, "20-240")).toBeUndefined();
    expect(opusErrorStatus(new Error("other"))).toBeUndefined();
  });

  test("accepts 10 ms by default and keeps Ready", async () => {
    const doc = new FakeDocument();
    bindPage(doc as unknown as Document);
    const socket = FakeWebSocket.instances[0]!;
    socket.open();
    socket.message(ready(["flac"], "10-120"));
    await flush();

    expect(doc.status).toBe("Ready");
    expect(JSON.parse(socket.sent[0]!)).toMatchObject({ capabilities: { opus: { frameSizes: [20, 10] } } });

    doc.codec.value = "flac";
    doc.codec.dispatch("change");
    expect(doc.status).toBe("Ready");
    doc.codec.value = "opus";
    doc.codec.dispatch("change");
    expect(doc.status).toBe("Ready");
  });

  test("shows 5 ms opus frame not supported after a fatal handshake error", async () => {
    const doc = new FakeDocument();
    bindPage(doc as unknown as Document);
    const socket = FakeWebSocket.instances[0]!;
    socket.open();
    socket.message({ v: 1, type: "error", code: "unsupported_profile", fatal: true, message: "unsupported", profile: "5-40" });
    await flush();

    expect(doc.status).toBe("5 ms opus frame not supported");
  });

  test("ignores frame-size query parameters", async () => {
    for (const search of ["?opusFrame=5", "?opusFrame=11"]) {
      defineGlobal("location", { protocol: "http:", host: "localhost", href: `http://localhost/index.html${search}`, search });
      const doc = new FakeDocument();
      bindPage(doc as unknown as Document);
      const socket = FakeWebSocket.instances.at(-1)!;
      socket.open();
      socket.message(ready(["opus"], "10-120"));
      await flush();

      expect(doc.status).toBe("Ready");
      expect(JSON.parse(socket.sent[0]!)).toMatchObject({ capabilities: { opus: { frameSizes: [20, 10] } } });
    }
  });

  test("shows 10 ms opus frame not supported for an invalid-media error with profile", async () => {
    const doc = new FakeDocument();
    bindPage(doc as unknown as Document);
    const socket = FakeWebSocket.instances[0]!;
    socket.open();
    socket.message({ v: 1, type: "error", code: "invalid_media", fatal: true, message: "bad", profile: "10-120" });
    await flush();

    expect(doc.status).toBe("10 ms opus frame not supported");
  });

  test("keeps Ready for a supported 20 ms profile", async () => {
    const doc = new FakeDocument();
    bindPage(doc as unknown as Document);
    const socket = FakeWebSocket.instances[0]!;
    socket.open();
    socket.message(ready(["opus", "flac"], "20-240"));
    await flush();

    expect(doc.status).toBe("Ready");
  });

  test("uses local seq and revision ACKs for the exact 40, 41, 42 sequence", async () => {
    const doc = new FakeDocument();
    bindPage(doc as unknown as Document);
    const socket = FakeWebSocket.instances[0]!;
    socket.open();
    socket.message(ready(["opus"], "20-240"));
    socket.message(snapshot(40, 0));
    await flush();

    expect(doc.level.textContent).toBe("40");
    expect(doc.set.value).toBe("40");

    localLevel(doc, 41);
    expect(doc.level.textContent).toBe("41");
    expect(sentVolumes(socket)).toEqual([{ v: 1, type: "volume", level: 41, seq: 1 }]);

    localLevel(doc, 42);
    expect(doc.level.textContent).toBe("42");
    expect(sentVolumes(socket)).toEqual([
      { v: 1, type: "volume", level: 41, seq: 1 },
      { v: 1, type: "volume", level: 42, seq: 2 },
    ]);

    socket.message({ v: 1, type: "volume", level: 40, revision: 0 });
    expect(doc.level.textContent).toBe("42");
    socket.message({ v: 1, type: "volume", level: 41, revision: 1, ack: 1 });
    expect(doc.level.textContent).toBe("42");
    socket.message({ v: 1, type: "volume", level: 42, revision: 2, ack: 2 });
    expect(doc.level.textContent).toBe("42");
    expect(doc.set.value).toBe("42");
  });

  test("debounce sends only the newest local intent without reusing its seq", async () => {
    vi.useFakeTimers();
    const doc = new FakeDocument();
    bindPage(doc as unknown as Document);
    const socket = FakeWebSocket.instances[0]!;
    socket.open();
    socket.message(ready(["opus"], "20-240"));
    socket.message(snapshot(40, 0));
    await flush();

    localLevel(doc, 41, false);
    vi.advanceTimersByTime(199);
    expect(sentVolumes(socket)).toEqual([]);
    localLevel(doc, 42, false);
    expect(doc.level.textContent).toBe("42");
    vi.advanceTimersByTime(199);
    expect(sentVolumes(socket)).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(sentVolumes(socket)).toEqual([{ v: 1, type: "volume", level: 42, seq: 2 }]);

    doc.set.dispatch("change");
    expect(sentVolumes(socket)).toHaveLength(1);
  });

  test("ignores stale revisions, buffers remote updates while pending, and applies newer remote state", async () => {
    const doc = new FakeDocument();
    bindPage(doc as unknown as Document);
    const socket = FakeWebSocket.instances[0]!;
    socket.open();
    socket.message(ready(["opus"], "20-240"));
    socket.message(snapshot(40, 0));
    await flush();

    socket.message({ v: 1, type: "volume", level: 44, revision: 1 });
    expect(doc.level.textContent).toBe("44");
    expect(sentVolumes(socket)).toEqual([]);
    socket.message({ v: 1, type: "volume", level: 99, revision: 1 });
    socket.message({ v: 1, type: "volume", level: 45, revision: 0 });
    expect(doc.level.textContent).toBe("44");

    localLevel(doc, 50);
    socket.message({ v: 1, type: "volume", level: 60, revision: 2 });
    socket.message({ v: 1, type: "volume", level: 61, revision: 3 });
    expect(doc.level.textContent).toBe("50");
    socket.message({ v: 1, type: "volume", level: 62, revision: 4, ack: 99 });
    expect(doc.level.textContent).toBe("50");
    socket.message({ v: 1, type: "volume", level: 50, revision: 5, ack: 1 });
    expect(doc.level.textContent).toBe("50");

    socket.message({ v: 1, type: "volume", level: 63, revision: 6 });
    expect(doc.level.textContent).toBe("63");

    localLevel(doc, 64);
    socket.message({ v: 1, type: "volume", level: 70, revision: 7 });
    localLevel(doc, 65);
    socket.message({ v: 1, type: "volume", level: 64, revision: 8, ack: 2 });
    expect(doc.level.textContent).toBe("65");
    socket.message({ v: 1, type: "volume", level: 65, revision: 9, ack: 3 });
    expect(doc.level.textContent).toBe("65");
  });

  test("a newer pending remote wins over an older matching ACK", async () => {
    const doc = new FakeDocument();
    bindPage(doc as unknown as Document);
    const socket = FakeWebSocket.instances[0]!;
    socket.open();
    socket.message(ready(["opus"], "20-240"));
    socket.message(snapshot(40, 0));
    await flush();

    localLevel(doc, 41);
    socket.message({ v: 1, type: "volume", level: 50, revision: 2 });
    socket.message({ v: 1, type: "volume", level: 41, revision: 1, ack: 1 });

    expect(doc.level.textContent).toBe("50");
  });

  test("resets revision and seq state for a replacement WebSocket", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const doc = new FakeDocument();
    bindPage(doc as unknown as Document);
    const first = FakeWebSocket.instances[0]!;
    first.open();
    first.message(ready(["opus"], "20-240"));
    first.message(snapshot(40, 7));
    first.message({ v: 1, type: "volume", level: 41, revision: 8 });
    localLevel(doc, 42);
    expect(sentVolumes(first)).toEqual([{ v: 1, type: "volume", level: 42, seq: 1 }]);
    await flush();
    first.close();

    const track = { contentHint: "", addEventListener: () => undefined };
    const media = {
      getAudioTracks: () => [track],
      getTracks: () => [{ stop: () => undefined }],
    };
    defineGlobal("navigator", {
      mediaDevices: {
        enumerateDevices: async () => [{ kind: "audioinput", label: "Microphone", deviceId: "mic" }],
        getUserMedia: async () => Promise.reject(new Error("unused")),
        getDisplayMedia: async () => media,
      },
    });
    defineGlobal("RTCPeerConnection", class {
      addTransceiver(): void {}
      getSenders(): [] {
        return [];
      }
      createOffer(): Promise<never> {
        return Promise.reject(new Error("test complete"));
      }
      close(): void {}
    });

    doc.cast.dispatch("click");
    for (let attempt = 0; attempt < 5 && FakeWebSocket.instances.length < 2; attempt++) {
      await flush();
    }
    const replacement = FakeWebSocket.instances[1]!;
    replacement.open();
    replacement.message(ready(["opus"], "20-240"));
    replacement.message(snapshot(9, 0));
    expect(doc.level.textContent).toBe("9");

    localLevel(doc, 10);
    expect(sentVolumes(replacement)).toEqual([{ v: 1, type: "volume", level: 10, seq: 1 }]);
    await flush();
  });
});
