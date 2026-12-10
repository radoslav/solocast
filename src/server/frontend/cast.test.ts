import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { createBrowserCast as createFromPage } from "../static/index.js";
import { createBrowserCast, type BrowserCast, type BrowserPeer, type BrowserSocket } from "./cast.ts";
import type { BrowserFlacCapture } from "./flac-capture.ts";
import type { CastTimers } from "../../shared/cast-session.ts";
import { FLAC_CHANNEL_LABEL, FLAC_CHANNEL_PROTOCOL, OPUS_FMTP } from "../../shared/constants.ts";
import { fakeTimers, flush, testAnswerSdp, testOfferSdp } from "../../test/fixtures.ts";
import { FakeDataChannel as BaseFakeDataChannel } from "../../test/fake-data-channel.ts";

class FakeDataChannel extends BaseFakeDataChannel {
  readonly sent: unknown[];
  closed = false;
  readonly label: string;
  readonly init: { ordered: boolean; protocol: string };

  constructor(label: string, init: { ordered: boolean; protocol: string }) {
    const sent: unknown[] = [];
    super({ onSend: (data) => sent.push(data) });
    this.sent = sent;
    this.label = label;
    this.init = init;
  }

  override close(): void {
    this.closed = true;
    super.close();
  }
}

class FakePeer implements BrowserPeer {
  readonly iceServers: unknown;
  readonly transceivers: Array<{ direction: string }> = [];
  readonly added: unknown[] = [];
  readonly channels: FakeDataChannel[] = [];
  connectionState = "new";
  iceGatheringState = "new";
  signalingState = "stable";
  localDescription: { sdp: string } | null = null;
  closed = false;
  closeCalls = 0;
  remoteAnswers = 0;
  bitrateCalls = 0;
  private listeners = new Map<string, Set<(event?: { candidate?: unknown }) => void>>();

  constructor(config: { iceServers: never[] }) {
    this.iceServers = config.iceServers;
  }

  addTransceiver(_track: unknown, init: { direction: string }): void {
    this.transceivers.push({ direction: init.direction });
  }

  createDataChannel(label: string, init: { ordered: boolean; protocol: string }): FakeDataChannel {
    const channel = new FakeDataChannel(label, init);
    this.channels.push(channel);
    return channel;
  }

  addTrack(...args: unknown[]): void {
    this.added.push(args);
  }

  async createOffer(): Promise<{ sdp: string }> {
    return { sdp: testOfferSdp(this.channels.length > 0 ? "flac" : "opus") };
  }

  async setLocalDescription(desc: { sdp?: string }): Promise<void> {
    this.localDescription = {
      sdp: desc.sdp ?? testOfferSdp(this.channels.length > 0 ? "flac" : "opus"),
    };
    this.iceGatheringState = "complete";
  }

  async setRemoteDescription(): Promise<void> {
    this.remoteAnswers += 1;
  }

  listenerCount(): number {
    let count = 0;
    for (const listeners of this.listeners.values()) {
      count += listeners.size;
    }
    return count;
  }

  getSenders() {
    return [
      {
        getParameters: () => ({ encodings: [{}] }),
        setParameters: async () => {
          this.bitrateCalls += 1;
        },
      },
    ];
  }

  addEventListener(type: string, fn: (event?: { candidate?: unknown }) => void): void {
    const set = this.listeners.get(type) ?? new Set();
    set.add(fn);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, fn: (event?: { candidate?: unknown }) => void): void {
    this.listeners.get(type)?.delete(fn);
  }

  close(): void {
    this.closeCalls += 1;
    this.closed = true;
    this.connectionState = "closed";
  }

  connect(): void {
    this.connectionState = "connected";
    for (const fn of this.listeners.get("connectionstatechange") ?? []) {
      fn();
    }
  }
}

function fakeSocket(): BrowserSocket & { sent: string[]; closed: boolean; close(): void } {
  const sent: string[] = [];
  return {
    readyState: 1,
    sent,
    closed: false,
    send(data: string) {
      sent.push(data);
    },
    close() {
      this.closed = true;
      this.readyState = 3;
    },
  };
}

type Offer = {
  v: number;
  type: string;
  sdp: string;
  codec?: "opus" | "flac";
  sessionId: string;
  offerId: string;
  format?: unknown;
};

function offerAt(socket: BrowserSocket & { sent: string[] }, index: number): Offer {
  const offers = socket.sent.map((data) => JSON.parse(data) as Offer).filter((message) => message.type === "offer");
  const offer = offers[index];
  if (!offer) {
    throw new Error(`missing offer ${index}`);
  }
  if (!offer.sessionId || !offer.offerId) {
    throw new Error(`missing offer identifiers ${index}`);
  }
  return offer;
}

function ids(offer: Offer): { sessionId: string; offerId: string } {
  return {
    sessionId: offer.sessionId,
    offerId: offer.offerId,
  };
}

async function waitForOffers(socket: BrowserSocket & { sent: string[] }, count: number): Promise<void> {
  for (let i = 0; i < 30; i += 1) {
    const offers = socket.sent.filter((data) => (JSON.parse(data) as { type?: string }).type === "offer");
    if (offers.length >= count) {
      return;
    }
    await flush();
  }
  throw new Error(`expected ${count} offers`);
}

async function answer(cast: BrowserCast, offer: Offer): Promise<void> {
  const codec = offer.codec ?? "opus";
  cast.onMessage({
    v: 1,
    type: "answer",
    ...ids(offer),
    codec,
    ...(codec === "opus" ? { opus: { profile: "20-280" } } : {}),
    sdp: testAnswerSdp(codec),
  });
  await flush();
}

function activate(cast: BrowserCast, offer: Offer): void {
  cast.onMessage({ v: 1, type: "active", ...ids(offer) });
}

function cases(
  create: (timers: CastTimers, PeerConnection: new (config: { iceServers: never[] }) => BrowserPeer) => BrowserCast,
): void {
  test("offers sendonly tuned opus and does not close the socket", async () => {
    const clock = fakeTimers();
    const box: { peer: FakePeer | null } = { peer: null };
    const cast = create(clock.timers, class extends FakePeer {
      constructor(config: { iceServers: never[] }) {
        super(config);
        box.peer = this;
      }
    });
    const peer = () => box.peer;
    const socket = fakeSocket();
    const starting = cast.start({ track: {}, stream: {}, socket });
    await waitForOffers(socket, 1);
    expect(peer()?.iceServers).toEqual([]);
    expect(peer()?.transceivers).toEqual([{ direction: "sendonly" }]);
    expect(peer()?.added).toEqual([]);
    const offerText = socket.sent[0] ?? "";
    expect(offerText.includes("\n")).toBe(false);
    const message = offerAt(socket, 0);
    expect(message).toMatchObject({ v: 1, type: "offer" });
    expect(message).toMatchObject({ codec: "opus", format: { sampleRate: 48_000, channels: 2, bitsPerSample: 16 } });
    expect(message.sessionId).toEqual(expect.any(String));
    expect(message.offerId).toEqual(expect.any(String));
    expect(message.sdp).toContain("a=rtpmap:111 opus/48000/2");
    expect(message.sdp).toContain(`a=fmtp:111 ${OPUS_FMTP};usedtx=0`);
    expect(message.sdp).toContain("a=ptime:20");
    expect(message.sdp).toContain("useinbandfec=1");
    expect(message.sdp).toContain("a=candidate");
    await answer(cast, message);
    activate(cast, message);
    peer()?.connect();
    await starting;
    expect(peer()?.bitrateCalls).toBe(1);
    expect(cast.state).toBe("casting");
    cast.onMessage({
      v: 1,
      type: "error",
      ...ids(message),
      code: "invalid_volume",
      fatal: false,
      message: "invalid volume",
    });
    expect(cast.state).toBe("casting");
    expect(socket.closed).toBe(false);
    const stopping = cast.stop();
    clock.fire(200);
    await flush();
    const eosText = socket.sent.at(-1) ?? "";
    expect(eosText.includes("\n")).toBe(false);
    const eos = JSON.parse(eosText) as Record<string, unknown>;
    expect(eos).toEqual({ v: 1, type: "eos", ...ids(message) });
    cast.onMessage({ v: 1, type: "finished", ...ids(message) });
    await stopping;
    expect(peer()?.closed).toBe(true);
    expect(socket.closed).toBe(false);
  });

  test("stop during bitrate setup sends no offer", async () => {
    const gate: { release: (() => void) | null } = { release: null };
    class HangingPeer extends FakePeer {
      override getSenders() {
        return [
          {
            getParameters: () => ({ encodings: [{}] }),
            setParameters: () =>
              new Promise<undefined>((resolve) => {
                gate.release = () => resolve(undefined);
              }),
          },
        ];
      }
    }
    const clock = fakeTimers();
    const cast = create(clock.timers, HangingPeer);
    const socket = fakeSocket();
    const starting = cast.start({ track: {}, stream: {}, socket });
    await flush();
    cast.abort();
    gate.release?.();
    await starting;
    expect(socket.sent).toEqual([]);
    expect(socket.closed).toBe(false);
    expect(cast.peer?.close).toBeTypeOf("function");
    const closed = (cast.peer as FakePeer | null)?.closed;
    expect(closed).toBe(true);
  });
}

describe("Messages: the browser offer is sendonly and ends without closing the socket", () => {
  cases((timers, PeerConnection) => createBrowserCast({ timers, PeerConnection }));
});

describe("the existing index.js bundle follows the same Opus offer rules", () => {
  cases((timers, PeerConnection) => createFromPage({ timers, PeerConnection }));
});

test("a new pending session does not close the previous active session", async () => {
  const clock = fakeTimers();
  const peers: FakePeer[] = [];
  const cast = createBrowserCast({
    timers: clock.timers,
    PeerConnection: class extends FakePeer {
      constructor(config: { iceServers: never[] }) {
        super(config);
        peers.push(this);
      }
    },
  });
  const socket = fakeSocket();
  let firstStops = 0;
  const firstStream = { getTracks: () => [{ stop: () => { firstStops += 1; } }] };
  const first = cast.start({ track: {}, stream: firstStream, socket });
  await waitForOffers(socket, 1);
  const firstOffer = offerAt(socket, 0);
  await answer(cast, firstOffer);
  activate(cast, firstOffer);
  peers[0]?.connect();
  await first;

  const second = cast.start({ track: {}, stream: {}, socket });
  await waitForOffers(socket, 2);
  const secondOffer = offerAt(socket, 1);
  expect(peers[0]?.closed).toBe(false);
  expect(firstStops).toBe(0);
  expect(cast.state).toBe("connecting");

  cast.onMessage(null);
  cast.onMessage({ v: 1, type: "answer", sessionId: 4, offerId: false });
  cast.onMessage({ v: 1, type: "replaced", sessionId: firstOffer.sessionId, offerId: "stale-offer" });
  await answer(cast, secondOffer);
  peers[1]?.connect();
  await flush();
  expect(peers[0]?.closed).toBe(false);
  expect(peers[1]?.closed).toBe(false);

  cast.onMessage({ v: 1, type: "replaced", ...ids(firstOffer) });
  expect(peers[0]?.closed).toBe(true);
  expect(firstStops).toBe(1);
  expect(peers[1]?.closed).toBe(false);
  activate(cast, secondOffer);
  await second;
  expect(cast.state).toBe("casting");
  expect(socket.closed).toBe(false);
  cast.abort();
});

test("repeated takeover and abort ignore stale work without duplicate cleanup", async () => {
  const clock = fakeTimers();
  const peers: FakePeer[] = [];
  const errors: Error[] = [];
  const trackStops = [0, 0, 0];
  const cast = createBrowserCast({
    timers: clock.timers,
    PeerConnection: class extends FakePeer {
      constructor(config: { iceServers: never[] }) {
        super(config);
        peers.push(this);
      }
    },
    onError: (error) => errors.push(error),
  });
  const socket = fakeSocket();
  const stream = (index: number) => ({
    getTracks: () => [{
      stop: () => {
        trackStops[index] = (trackStops[index] ?? 0) + 1;
      },
    }],
  });

  const first = cast.start({ track: {}, stream: stream(0), socket });
  await waitForOffers(socket, 1);
  const a = offerAt(socket, 0);
  await answer(cast, a);
  peers[0]!.connect();
  activate(cast, a);
  await first;
  expect(cast.state).toBe("casting");

  const second = cast.start({ track: {}, stream: stream(1), socket });
  void second.catch(() => undefined);
  await waitForOffers(socket, 2);
  const b = offerAt(socket, 1);
  await answer(cast, b);
  expect(cast.state).toBe("connecting");
  expect(peers[1]!.closed).toBe(false);

  const third = cast.start({ track: {}, stream: stream(2), socket });
  await waitForOffers(socket, 3);
  const c = offerAt(socket, 2);
  cast.onMessage({ v: 1, type: "replaced", ...ids(b) });
  await expect(second).rejects.toThrow("replaced");
  expect(peers[0]!.closeCalls).toBe(0);
  expect(peers[1]!.closeCalls).toBe(1);
  expect(peers[2]!.closeCalls).toBe(0);
  expect(trackStops).toEqual([0, 1, 0]);

  await answer(cast, c);
  peers[2]!.connect();
  activate(cast, c);
  await third;
  expect(cast.state).toBe("casting");
  expect(cast.peer).toBe(peers[2]);
  expect(peers[0]!.closed).toBe(false);

  cast.onMessage({ v: 1, type: "replaced", ...ids(a) });
  expect(peers[0]!.closeCalls).toBe(1);
  expect(trackStops).toEqual([1, 1, 0]);

  for (const [index, stale] of [a, b].entries()) {
    await answer(cast, stale);
    peers[index]!.connect();
    activate(cast, stale);
    cast.onMessage({ v: 1, type: "replaced", ...ids(stale) });
    cast.onMessage({ v: 1, type: "finished", ...ids(stale) });
  }
  await flush();
  expect(cast.state).toBe("casting");
  expect(cast.peer).toBe(peers[2]);
  expect(peers.map((peer) => peer.closeCalls)).toEqual([1, 1, 0]);
  expect(peers.map((peer) => peer.remoteAnswers)).toEqual([1, 1, 1]);
  expect(peers.map((peer) => peer.listenerCount())).toEqual([0, 0, 0]);
  expect(trackStops).toEqual([1, 1, 0]);
  expect(errors).toEqual([]);

  cast.abort();
  expect(cast.state).toBe("done");
  expect(peers.map((peer) => peer.closeCalls)).toEqual([1, 1, 1]);
  expect(trackStops).toEqual([1, 1, 1]);
  const sentAfterAbort = [...socket.sent];

  cast.abort();
  cast.onSocketClose();
  cast.onSocketClose();
  await cast.stop();
  await cast.stop();
  for (const [index, stale] of [a, b, c].entries()) {
    await answer(cast, stale);
    peers[index]!.connect();
    activate(cast, stale);
    cast.onMessage({ v: 1, type: "replaced", ...ids(stale) });
    cast.onMessage({ v: 1, type: "finished", ...ids(stale) });
    cast.onMessage({ v: 1, type: "finished", ...ids(stale) });
    cast.onMessage({
      v: 1,
      type: "error",
      ...ids(stale),
      code: "cast_unavailable",
      fatal: true,
      message: "late stale error",
    });
  }
  cast.onMessage({ v: 1, type: "error", code: "cast_unavailable", fatal: true, message: "late global error" });
  await flush();

  expect(cast.state).toBe("done");
  expect(peers.map((peer) => peer.closeCalls)).toEqual([1, 1, 1]);
  expect(peers.map((peer) => peer.remoteAnswers)).toEqual([1, 1, 1]);
  expect(peers.map((peer) => peer.listenerCount())).toEqual([0, 0, 0]);
  expect(trackStops).toEqual([1, 1, 1]);
  expect(errors).toEqual([]);
  expect(socket.sent).toEqual(sentAfterAbort);
  expect(socket.closed).toBe(false);
  expect(clock.pending).toEqual([]);
});

test("FLAC uses a reliable ordered DataChannel and flushes before cleanup", async () => {
  const clock = fakeTimers();
  const peers: FakePeer[] = [];
  const events: string[] = [];
  let releaseFinish: (() => void) | undefined;
  const capture: BrowserFlacCapture = {
    async prepare() {
      events.push("capture prepare");
    },
    async start() {
      events.push("capture start");
    },
    finish() {
      events.push("capture finish");
      return new Promise<void>((resolve) => {
        releaseFinish = () => {
          events.push("capture flushed");
          resolve();
        };
      });
    },
    abort() {
      events.push("capture abort");
    },
  };
  const cast = createBrowserCast({
    timers: clock.timers,
    PeerConnection: class extends FakePeer {
      constructor(config: { iceServers: never[] }) {
        super(config);
        peers.push(this);
      }
    },
    createFlacCapture() {
      return capture;
    },
  });
  const socket = fakeSocket();
  const stream = { getTracks: () => [{ stop: () => { events.push("tracks stop"); } }] };
  const starting = cast.start({ track: {}, stream, socket, codec: "flac" });
  await waitForOffers(socket, 1);
  expect(events).toEqual(["capture prepare"]);
  const offer = offerAt(socket, 0);
  const peer = peers[0];
  const channel = peer?.channels[0];
  expect(offer.codec).toBe("flac");
  expect(peer?.transceivers).toEqual([]);
  expect(channel?.label).toBe(FLAC_CHANNEL_LABEL);
  expect(channel?.init).toEqual({ ordered: true, protocol: FLAC_CHANNEL_PROTOCOL });
  await answer(cast, offer);
  peer?.connect();
  activate(cast, offer);
  await starting;
  expect(events).toEqual(["capture prepare", "capture start"]);

  const stopping = cast.stop();
  await flush();
  expect(events).toEqual(["capture prepare", "capture start", "capture finish"]);
  expect(peer?.closed).toBe(false);
  expect(channel?.closed).toBe(false);
  releaseFinish?.();
  await flush();
  expect(peer?.closed).toBe(false);
  expect(socket.sent.some((data) => (JSON.parse(data) as { type?: string }).type === "eos")).toBe(false);
  cast.onMessage({ v: 1, type: "finished", ...ids(offer) });
  await stopping;
  expect(events).toEqual(["capture prepare", "capture start", "capture finish", "capture flushed", "capture abort", "tracks stop"]);
  expect(peer?.closed).toBe(true);
  expect(channel?.closed).toBe(true);
  expect(socket.closed).toBe(false);
});

test("FLAC abort is immediate and never finalizes live audio", async () => {
  const clock = fakeTimers();
  const peers: FakePeer[] = [];
  const events: string[] = [];
  const capture: BrowserFlacCapture = {
    async prepare() {
      events.push("capture prepare");
    },
    async start() {
      events.push("capture start");
    },
    async finish() {
      events.push("capture finish");
    },
    abort() {
      events.push("capture abort");
    },
  };
  const cast = createBrowserCast({
    timers: clock.timers,
    PeerConnection: class extends FakePeer {
      constructor(config: { iceServers: never[] }) {
        super(config);
        peers.push(this);
      }
    },
    createFlacCapture: () => capture,
  });
  const socket = fakeSocket();
  const stream = { getTracks: () => [{ stop: () => { events.push("tracks stop"); } }] };
  const starting = cast.start({ track: {}, stream, socket, codec: "flac" });
  await waitForOffers(socket, 1);
  const offer = offerAt(socket, 0);
  await answer(cast, offer);
  peers[0]?.connect();
  activate(cast, offer);
  await starting;
  cast.abort();
  expect(events).toEqual(["capture prepare", "capture start", "capture abort", "tracks stop"]);
  expect(peers[0]?.closed).toBe(true);
  expect(peers[0]?.channels[0]?.closed).toBe(true);
  await cast.stop();
  expect(events).not.toContain("capture finish");
  expect(socket.closed).toBe(false);
});

test("preserves code and profile on an active server error", async () => {
  const clock = fakeTimers();
  const errors: Error[] = [];
  const cast = createBrowserCast({
    timers: clock.timers,
    PeerConnection: class extends FakePeer {},
    onError: (error) => errors.push(error),
  });
  const socket = fakeSocket();
  const starting = cast.start({ track: {}, stream: {}, socket });
  await waitForOffers(socket, 1);
  const offer = offerAt(socket, 0);
  await answer(cast, offer);
  (cast.peer as FakePeer | null)?.connect();
  activate(cast, offer);
  await starting;

  cast.onMessage({ v: 1, type: "error", ...ids(offer), code: "invalid_media", fatal: true, message: "bad TOC", profile: "10-120" });
  expect(errors).toHaveLength(1);
  expect(errors[0]).toMatchObject({ code: "invalid_media", profile: "10-120" });
});

test("index.js does not include the Node client", () => {
  const js = readFileSync(new URL("../static/index.js", import.meta.url), "utf8");
  expect(js).not.toContain("werift");
  expect(js).not.toContain("opusscript");
  expect(js).not.toContain("LineBuffer");
  expect(js).not.toContain("node:");
});
