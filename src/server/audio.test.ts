import { expect, test, vi } from "vitest";
import { GenericNack, RtcpTransportLayerFeedback, type RTCPeerConnection, type RtpPacket } from "werift";
import { createOpusMedia as createOpusMediaWithToc } from "./audio.ts";
import { createMemoryPlayback, type Playback } from "./playback.ts";
import type { OpusCodec } from "../shared/opus.ts";
import type { SdpProfile } from "../shared/sdp-profile.ts";
import { LatencyTelemetry } from "../shared/latency.ts";
import { LATENCY_PROFILES } from "../shared/latency-profile.ts";
import { LatencyDiagnostics } from "./latency-diagnostics.ts";
import { ReorderBuffer } from "./reorder.ts";
import { FRAME_BYTES } from "../shared/constants.ts";
import { deferred, testAnswerSdp, flush, waitFor } from "../test/fixtures.ts";

function createOpusMedia(options: Parameters<typeof createOpusMediaWithToc>[0]) {
  return createOpusMediaWithToc({ validateToc: false, getRttMs: () => 1, ...options });
}

function fakeOpusPeer(options: { nack?: boolean; gatheredSdp?: string } = {}) {
  let rtp: ((packet: RtpPacket) => void) | undefined;
  const nacks: GenericNack[] = [];
  const receiver = {
    rtcpSsrc: 77,
    transport: {
      sendRtcp(packets: RtcpTransportLayerFeedback[]) {
        for (const packet of packets) {
          if (packet.feedback instanceof GenericNack) {
            nacks.push(packet.feedback);
          }
        }
        return 1;
      },
    },
  };
  const pc = {
    connectionState: "connected",
    ontrack: undefined as ((event: unknown) => void) | undefined,
    async setRemoteDescription() {
      pc.ontrack?.({
        transceiver: { receiver },
        track: {
          onReceiveRtp: {
            subscribe(callback: (packet: RtpPacket) => void) {
              rtp = callback;
              return {
                unSubscribe() {
                  if (rtp === callback) {
                    rtp = undefined;
                  }
                },
                disposer() {},
              };
            },
          },
        },
      } as any);
    },
    async createAnswer() {
      const sdp = testAnswerSdp("opus");
      return { sdp: options.nack ? sdp.replace("a=recvonly", "a=rtcp-fb:111 nack\r\na=recvonly") : sdp };
    },
    async setLocalDescription(description: { sdp: string }) {
      (pc as any).localDescription = { sdp: options.gatheredSdp ?? description.sdp };
    },
    async close() {},
  } as unknown as RTCPeerConnection;
  return {
    pc,
    nacks,
    setConnectionState(state: string) {
      (pc as any).connectionState = state;
    },
    emit(seq: number, timestamp: number, payload: Buffer, ssrc = 1) {
      rtp?.({ header: { sequenceNumber: seq, timestamp, payloadType: 111, ssrc }, payload } as RtpPacket);
    },
    hasRtpListener() {
      return rtp !== undefined;
    },
  };
}

function opusProfile(nack = false): SdpProfile {
  return { codec: "opus", sdp: "", direction: "sendonly", payloadType: 111, nack, fec: true, opusProfile: "20-280" };
}

function captureScheduler() {
  const timers: Array<{ fn: () => void; ms: number | undefined }> = [];
  const spy = vi.spyOn(globalThis, "setInterval").mockImplementation(((fn: () => void, ms?: number) => {
    timers.push({ fn, ms });
    return 1;
  }) as unknown as typeof setInterval);
  let now = 0;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
  return {
    timers,
    set(nowMs: number) {
      now = nowMs;
    },
    tick(atMs: number) {
      now = atMs;
      timers[0]?.fn();
    },
    restore() {
      clock.mockRestore();
      spy.mockRestore();
    },
  };
}

async function passthroughCodec(): Promise<OpusCodec> {
  return {
    encode: (pcm) => pcm,
    decode: (packet) => packet.length === 0 ? Buffer.alloc(11_520) : packet,
    delete() {},
  };
}

test("negotiate returns the gathered Opus answer with candidates and the negotiated profile", async () => {
  const gatheredSdp = testAnswerSdp("opus")
    .replace("192.0.2.10 50000", "192.0.2.11 50001")
    .replace("a=recvonly", "a=rtcp-fb:111 nack\r\na=recvonly");
  const { pc } = fakeOpusPeer({ nack: true, gatheredSdp });
  const media = createOpusMedia({
    pc,
    profile: opusProfile(true),
    createPlayback: () => createMemoryPlayback(),
    createCodec: passthroughCodec,
  });
  try {
    const answer = await media.negotiate("v=0");

    expect(answer).toContain("192.0.2.11 50001");
    expect(answer).not.toContain("192.0.2.10 50000");
    expect(answer).toContain("a=end-of-candidates");
    expect(answer).toContain("a=rtcp-fb:111 nack");
    expect(answer).toContain("a=ptime:20");
    expect(answer).toContain("maxaveragebitrate=128000");
    expect(answer).toContain("useinbandfec=1");
  } finally {
    media.abort();
  }
});

test("negotiate rejects a missing gathered local answer", async () => {
  const { pc } = fakeOpusPeer();
  (pc as any).setLocalDescription = async () => {
    (pc as any).localDescription = null;
  };
  const media = createOpusMedia({
    pc,
    createPlayback: () => createMemoryPlayback(),
    createCodec: passthroughCodec,
  });
  try {
    await expect(media.negotiate("v=0")).rejects.toThrow("missing local answer");
  } finally {
    media.abort();
  }
});

test("negotiate rejects a gathered answer without host candidates", async () => {
  const gatheredSdp = testAnswerSdp("opus")
    .split("\r\n")
    .filter((line) => !line.startsWith("a=candidate:"))
    .join("\r\n");
  const { pc } = fakeOpusPeer({ gatheredSdp });
  const media = createOpusMedia({
    pc,
    createPlayback: () => createMemoryPlayback(),
    createCodec: passthroughCodec,
  });
  try {
    await expect(media.negotiate("v=0")).rejects.toThrow("missing host ICE candidate");
  } finally {
    media.abort();
  }
});

test("codec preparation failure does not leak playback", async () => {
  const playback = createMemoryPlayback();
  const errors: Error[] = [];
  const pc = {
    ontrack: undefined,
    close: () => Promise.resolve(),
  } as unknown as RTCPeerConnection;
  const media = createOpusMedia({
    pc,
    createPlayback: () => playback,
    createCodec: async () => {
      throw new Error("codec failed");
    },
  });
  media.onError = (err) => errors.push(err);
  await flush();
  media.abort();
  expect(errors.map((err) => err.message)).toEqual(["codec failed"]);
  expect(playback.aborted).toBe(true);
});

test("EOS decodes a packet still buffered in startup reorder", async () => {
  const playback = createMemoryPlayback();
  const { pc, emit } = fakeOpusPeer();
  const media = createOpusMedia({ pc, createPlayback: () => playback, createCodec: passthroughCodec });
  await media.negotiate("v=0");
  await media.waitReady(100);
  media.activate();
  const payload = Buffer.alloc(FRAME_BYTES, 7);
  emit(0, 0, payload);
  expect(playback.frames).toHaveLength(0);
  await media.finish({
    v: 1,
    type: "eos",
    sessionId: "00000000-0000-4000-8000-000000000001",
    offerId: "10000000-0000-4000-8000-000000000002",
    lastSeq: 0,
    lastTimestamp: 0,
  });
  expect(playback.frames).toEqual([payload]);
  expect(playback.finished).toBe(true);
});

test("records the server media pipeline in bounded telemetry", async () => {
  const scheduler = captureScheduler();
  const telemetry = new LatencyTelemetry({ enabled: true });
  const playback = createMemoryPlayback();
  const { pc, emit } = fakeOpusPeer();
  const media = createOpusMedia({
    pc,
    createPlayback: () => playback,
    createCodec: passthroughCodec,
    targetMs: 0,
    telemetry,
  });
  try {
    await media.negotiate("v=0");
    await media.waitReady(100);
    media.activate();
    emit(0, 0, Buffer.alloc(FRAME_BYTES, 1));
    scheduler.tick(80);
    await waitFor(() => playback.frames.length === 1);

    const names = telemetry.snapshot().map((event) => event.event);
    for (const event of ["rtp.receive", "reorder.release", "decode", "enqueue", "playback.write", "playback.drain"]) {
      expect(names).toContain(event);
    }
    expect(telemetry.snapshot().find((event) => event.event === "rtp.receive")).toMatchObject({ ssrc: 1, seq: 0 });
  } finally {
    media.abort();
    scheduler.restore();
  }
});

test("latency diagnostics excludes pre-active RTP and closes with the media session", async () => {
  const scheduler = captureScheduler();
  const telemetry = new LatencyTelemetry({ enabled: true });
  const logs: string[] = [];
  const diagnostics = new LatencyDiagnostics({ profile: "20-240", log: (line) => logs.push(line), telemetry });
  const playback = createMemoryPlayback();
  const { pc, emit } = fakeOpusPeer();
  const media = createOpusMedia({
    pc,
    createPlayback: () => playback,
    createCodec: passthroughCodec,
    targetMs: 0,
    diagnostics,
  });
  try {
    await media.negotiate("v=0");
    await media.waitReady(100);
    emit(0, 0, Buffer.alloc(FRAME_BYTES, 1));
    scheduler.tick(1_000);
    expect(scheduler.timers).toHaveLength(1);

    media.activate();
    emit(1, 960, Buffer.alloc(FRAME_BYTES, 2));
    scheduler.tick(1_100);
    media.abort();

    expect(logs).toHaveLength(2);
    expect(logs[0]).toBe("latency opus 20-240 negotiation nackNegotiated=0 offerFec=0 answerFec=1");
    expect(logs[1]).toContain("latency opus 20-240 final=true window=100ms");
    expect(logs[1]).toContain("rtp=1");
    expect(logs[1]).toContain("drop=0");
    expect(logs[1]).toContain("resync=0");
  } finally {
    media.abort();
    scheduler.restore();
  }
});

test("reports the final RTP idle age when the profile watchdog closes a session", async () => {
  const scheduler = captureScheduler();
  const logs: string[] = [];
  const diagnostics = new LatencyDiagnostics({ profile: "20-200", log: (line) => logs.push(line) });
  const playback = createMemoryPlayback();
  const { pc, emit } = fakeOpusPeer();
  const media = createOpusMedia({
    pc,
    createPlayback: () => playback,
    createCodec: passthroughCodec,
    latency: LATENCY_PROFILES["20-200"],
    diagnostics,
  });
  media.onError = () => media.abort();
  try {
    await media.negotiate("v=0");
    await media.waitReady(100);
    media.activate();
    emit(0, 0, Buffer.alloc(FRAME_BYTES, 1));

    scheduler.tick(30_001);

    expect(logs.at(-1)).toContain("final=true");
    expect(logs.at(-1)).toContain("rtpIdleMs=30001.0");
  } finally {
    media.abort();
    scheduler.restore();
  }
});

test("without telemetry or NACK the scheduler avoids diagnostic gap scans", async () => {
  const scheduler = captureScheduler();
  const missing = vi.spyOn(ReorderBuffer.prototype, "missing");
  const playback = createMemoryPlayback();
  const { pc, emit } = fakeOpusPeer();
  const media = createOpusMedia({ pc, createPlayback: () => playback, createCodec: passthroughCodec });
  try {
    await media.negotiate("v=0");
    await media.waitReady(100);
    media.activate();
    emit(0, 0, Buffer.alloc(FRAME_BYTES, 1));
    scheduler.tick(60);

    expect(missing).not.toHaveBeenCalled();
    expect(scheduler.timers).toHaveLength(1);
  } finally {
    media.abort();
    scheduler.restore();
    missing.mockRestore();
  }
});

for (const [name, packetCount, expectedStartMs] of [["20-280", 10, 180], ["20-240", 8, 140], ["20-200", 6, 100]] as const) {
  test(`${name} starts playout at the profile prebuffer and configures playback`, async () => {
    const scheduler = captureScheduler();
    const playback = createMemoryPlayback();
    const writeTimes: number[] = [];
    const write = playback.write.bind(playback);
    playback.write = (pcm) => {
      writeTimes.push(performance.now());
      write(pcm);
    };
    let playbackLatencyMs: number | undefined;
    const { pc, emit } = fakeOpusPeer();
    const latency = LATENCY_PROFILES[name];
    const media = createOpusMedia({
      pc,
      createPlayback(options) {
        playbackLatencyMs = options?.latencyMs;
        return playback;
      },
      createCodec: passthroughCodec,
      latency,
    });
    try {
      await media.negotiate("v=0");
      await media.waitReady(100);
      media.activate();
      expect(scheduler.timers[0]?.ms).toBe(latency.nackSchedulerMs);
      for (let seq = 0; seq < packetCount; seq += 1) {
        const at = seq * 20;
        emit(seq, seq * 960, Buffer.alloc(FRAME_BYTES, seq));
        scheduler.tick(at);
      }
      if (expectedStartMs > (packetCount - 1) * 20) {
        scheduler.tick(expectedStartMs);
      }
      await flush();

      expect(writeTimes).toEqual([expectedStartMs]);
      expect(playbackLatencyMs).toBe(latency.playbackLatencyMs);
    } finally {
      media.abort();
      scheduler.restore();
    }
  });
}

test("Opus media applies its responsive drift controller", async () => {
  const scheduler = captureScheduler();
  const telemetry = new LatencyTelemetry({ enabled: true });
  const firstWrite = deferred<void>();
  const firstGate = deferred<void>();
  let writes = 0;
  const playback: Playback = {
    aborted: false,
    write() {
      writes += 1;
      if (writes === 1) {
        firstWrite.resolve();
        return firstGate.promise;
      }
    },
    async finish() {},
    abort() {},
  };
  const latency = LATENCY_PROFILES["20-240"];
  const { pc, emit } = fakeOpusPeer();
  const media = createOpusMedia({
    pc,
    createPlayback: () => playback,
    createCodec: passthroughCodec,
    latency,
    targetMs: 0,
    telemetry,
  });
  try {
    await media.negotiate("v=0");
    await media.waitReady(100);
    media.activate();
    for (let seq = 0; seq < 6; seq += 1) {
      emit(seq, seq * 960, Buffer.alloc(FRAME_BYTES, seq));
    }
    scheduler.tick(latency.reorderWindowMs);
    await firstWrite.promise;
    scheduler.tick(2_000);
    firstGate.resolve();
    await waitFor(() => telemetry.snapshot().filter((event) => event.event === "playback.write").length === 2);

    const rates = telemetry.snapshot().filter((event) => event.event === "playback.write").map((event) => event.rate);
    expect(rates[0]).toBe(1);
    expect(rates[1]).toBeCloseTo(1.002, 8);
  } finally {
    media.abort();
    scheduler.restore();
  }
});


for (const [startTimestamp, nextTimestamp] of [[100_000, 5_000], [0, 0x8000_0000]] as const) {
  test(`timestamp reset ${startTimestamp} -> ${nextTimestamp} rebases instead of failing`, async () => {
    const playback = createMemoryPlayback();
    const errors: Error[] = [];
    const { pc, emit } = fakeOpusPeer();
    const media = createOpusMedia({ pc, createPlayback: () => playback, createCodec: passthroughCodec, targetMs: 0 });
    media.onError = (err) => errors.push(err);
    await media.negotiate("v=0");
    await media.waitReady(100);
    media.activate();
    emit(0, startTimestamp, Buffer.alloc(FRAME_BYTES, 1));
    await waitFor(() => playback.frames.length === 1);
    emit(1, nextTimestamp, Buffer.alloc(FRAME_BYTES, 2));
    await waitFor(() => playback.frames.length === 2);
    expect(errors).toEqual([]);
    await media.finish({
      v: 1,
      type: "eos",
      sessionId: "00000000-0000-4000-8000-000000000001",
      offerId: "10000000-0000-4000-8000-000000000002",
      lastSeq: 1,
      lastTimestamp: nextTimestamp,
    });
    expect(playback.frames).toHaveLength(2);
    expect(playback.finished).toBe(true);
    expect(errors).toEqual([]);
  });
}

test("records a reorder timestamp discontinuity separately from playout resync", async () => {
  const scheduler = captureScheduler();
  const telemetry = new LatencyTelemetry({ enabled: true });
  const playback = createMemoryPlayback();
  const { pc, emit } = fakeOpusPeer();
  const media = createOpusMedia({
    pc,
    createPlayback: () => playback,
    createCodec: passthroughCodec,
    targetMs: 0,
    telemetry,
  });
  try {
    await media.negotiate("v=0");
    await media.waitReady(100);
    media.activate();
    telemetry.clear();
    emit(0, 0, Buffer.alloc(FRAME_BYTES, 1));
    scheduler.tick(80);
    await waitFor(() => playback.frames.length === 1);
    emit(1, 2_000, Buffer.alloc(FRAME_BYTES, 2));
    await waitFor(() => playback.frames.length === 2);

    const events = telemetry.snapshot();
    expect(events.filter((event) => event.event === "reorder.release" && event.detail === "resync:timestamp-discontinuity")).toHaveLength(1);
    expect(events.filter((event) => event.event === "resync")).toEqual([]);
    expect(events.filter((event) => event.event === "rtp.gap")).toEqual([]);
  } finally {
    media.abort();
    scheduler.restore();
  }
});

test("an SSRC change rebases the sample timeline with a discontinuity", async () => {
  const playback = createMemoryPlayback();
  const errors: Error[] = [];
  const { pc, emit } = fakeOpusPeer();
  const media = createOpusMedia({ pc, createPlayback: () => playback, createCodec: passthroughCodec, targetMs: 0 });
  media.onError = (err) => errors.push(err);
  await media.negotiate("v=0");
  await media.waitReady(100);
  media.activate();
  const first = Buffer.alloc(FRAME_BYTES, 1);
  const second = Buffer.alloc(FRAME_BYTES, 2);
  emit(0, 1_000, first, 1);
  await waitFor(() => playback.frames.length === 1);
  emit(1, 5_000, second, 2);
  await waitFor(() => playback.frames.length === 2);
  expect(errors).toEqual([]);
  await media.finish({
    v: 1,
    type: "eos",
    sessionId: "00000000-0000-4000-8000-000000000001",
    offerId: "10000000-0000-4000-8000-000000000002",
    lastSeq: 1,
    lastTimestamp: 5_000,
  });
  expect(playback.frames).toEqual([first, second]);
  expect(errors).toEqual([]);
});

test("an SSRC change recreates decoder state before accepting the new source", async () => {
  const playback = createMemoryPlayback();
  const deleted: number[] = [];
  let created = 0;
  async function statefulCodec(): Promise<OpusCodec> {
    const id = ++created;
    return {
      encode: (pcm) => pcm,
      decode(packet) {
        const decoded = Buffer.from(packet);
        decoded[0] = id;
        return decoded;
      },
      delete() {
        deleted.push(id);
      },
    };
  }
  const { pc, emit } = fakeOpusPeer();
  const media = createOpusMedia({ pc, createPlayback: () => playback, createCodec: statefulCodec, targetMs: 0 });
  await media.negotiate("v=0");
  await media.waitReady(100);
  media.activate();
  emit(0, 1_000, Buffer.alloc(FRAME_BYTES, 9), 1);
  await waitFor(() => playback.frames.length === 1);

  emit(1, 5_000, Buffer.alloc(FRAME_BYTES, 8), 2);
  await waitFor(() => created === 2);
  await flush();
  await waitFor(() => playback.frames.length === 2);

  expect(created).toBe(2);
  expect(deleted).toEqual([1]);
  expect(playback.frames[0]?.[0]).toBe(1);
  expect(playback.frames[1]?.[0]).toBe(2);
  media.abort();
});

test("decoder reset rebases the first emitted packet rather than arrival order", async () => {
  const scheduler = captureScheduler();
  const playback = createMemoryPlayback();
  const errors: Error[] = [];
  const reset = deferred<OpusCodec>();
  let created = 0;
  async function codecFactory(): Promise<OpusCodec> {
    created += 1;
    return created === 1 ? passthroughCodec() : reset.promise;
  }
  const { pc, emit } = fakeOpusPeer();
  const media = createOpusMedia({ pc, createPlayback: () => playback, createCodec: codecFactory, targetMs: 60 });
  media.onError = (err) => errors.push(err);
  try {
    await media.negotiate("v=0");
    await media.waitReady(100);
    media.activate();
    emit(0, 0, Buffer.alloc(FRAME_BYTES, 0), 1);
    scheduler.tick(80);
    emit(3, 6_920, Buffer.alloc(FRAME_BYTES, 3), 2);
    emit(1, 5_000, Buffer.alloc(FRAME_BYTES, 1), 2);
    emit(2, 5_960, Buffer.alloc(FRAME_BYTES, 2), 2);
    await waitFor(() => created === 2);
    reset.resolve(await passthroughCodec());
    await flush();
    scheduler.tick(160);
    await waitFor(() => playback.frames.length === 3);

    expect(errors).toEqual([]);
    expect(playback.frames.map((frame) => frame[0])).toEqual([1, 2, 3]);
  } finally {
    reset.resolve(await passthroughCodec());
    media.abort();
    scheduler.restore();
  }
});

test("EOS waits for a pending SSRC decoder reset before flushing", async () => {
  const playback = createMemoryPlayback();
  const reset = deferred<OpusCodec>();
  let created = 0;
  async function codecFactory(): Promise<OpusCodec> {
    created += 1;
    return created === 1 ? passthroughCodec() : reset.promise;
  }
  const { pc, emit } = fakeOpusPeer();
  const media = createOpusMedia({ pc, createPlayback: () => playback, createCodec: codecFactory, targetMs: 0 });
  await media.negotiate("v=0");
  await media.waitReady(100);
  media.activate();
  emit(0, 1_000, Buffer.alloc(FRAME_BYTES, 1), 1);
  await waitFor(() => playback.frames.length === 1);
  emit(1, 5_000, Buffer.alloc(FRAME_BYTES, 2), 2);
  await waitFor(() => created === 2);

  let settled = false;
  const finishing = media.finish({
    v: 1,
    type: "eos",
    sessionId: "00000000-0000-4000-8000-000000000001",
    offerId: "10000000-0000-4000-8000-000000000002",
    lastSeq: 1,
    lastTimestamp: 5_000,
  });
  void finishing.finally(() => {
    settled = true;
  });
  await flush();
  expect(settled).toBe(false);
  reset.resolve(await passthroughCodec());
  await finishing;

  expect(playback.frames).toHaveLength(2);
  expect(playback.finished).toBe(true);
});

test("activation retains only the latest prebuffer of pre-active RTP", async () => {
  const scheduler = captureScheduler();
  const playback = createMemoryPlayback();
  const { pc, emit } = fakeOpusPeer();
  const media = createOpusMedia({ pc, createPlayback: () => playback, createCodec: passthroughCodec });
  try {
    await media.negotiate("v=0");
    await media.waitReady(100);
    for (let seq = 0; seq < 100; seq += 1) {
      emit(seq, seq * 960, Buffer.alloc(FRAME_BYTES, seq));
    }
    scheduler.tick(80);
    media.activate();
    await waitFor(() => playback.frames.length === 1);
    expect(playback.frames[0]).toEqual(Buffer.alloc(FRAME_BYTES, 90));
  } finally {
    media.abort();
    scheduler.restore();
  }
});

test("activation after a pre-active gap marks the next PCM block discontinuous", async () => {
  const scheduler = captureScheduler();
  const playback = createMemoryPlayback();
  const errors: Error[] = [];
  const { pc, emit } = fakeOpusPeer();
  const media = createOpusMedia({ pc, createPlayback: () => playback, createCodec: passthroughCodec, targetMs: 20 });
  media.onError = (err) => errors.push(err);
  try {
    await media.negotiate("v=0");
    await media.waitReady(100);
    emit(0, 0, Buffer.alloc(FRAME_BYTES, 0));
    emit(2, 1_920, Buffer.alloc(FRAME_BYTES, 2));
    emit(3, 2_880, Buffer.alloc(FRAME_BYTES, 3));
    scheduler.tick(80);
    media.activate();
    emit(3, 2_880, Buffer.alloc(FRAME_BYTES, 3));
    scheduler.tick(160);
    await waitFor(() => playback.frames.length === 2);

    expect(errors).toEqual([]);
    expect(playback.frames[0]).toEqual(Buffer.alloc(FRAME_BYTES, 0));
    expect(playback.frames[1]).toEqual(Buffer.alloc(FRAME_BYTES, 3));
  } finally {
    media.abort();
    scheduler.restore();
  }
});

test("activation rebases a backward RTP timestamp without a negative sample index", async () => {
  const scheduler = captureScheduler();
  const playback = createMemoryPlayback();
  const errors: Error[] = [];
  const { pc, emit } = fakeOpusPeer();
  const media = createOpusMedia({ pc, createPlayback: () => playback, createCodec: passthroughCodec, targetMs: 20 });
  media.onError = (err) => errors.push(err);
  try {
    await media.negotiate("v=0");
    await media.waitReady(100);
    emit(0, 10_000, Buffer.alloc(FRAME_BYTES, 0));
    scheduler.tick(80);
    media.activate();
    emit(1, 1_000, Buffer.alloc(FRAME_BYTES, 1));
    scheduler.tick(160);
    await waitFor(() => playback.frames.length === 2);

    expect(errors).toEqual([]);
    expect(playback.frames[1]).toEqual(Buffer.alloc(FRAME_BYTES, 1));
  } finally {
    media.abort();
    scheduler.restore();
  }
});

test("empty Opus media is ignored without breaking the sample timeline", async () => {
  const playback = createMemoryPlayback();
  const errors: Error[] = [];
  const { pc, emit } = fakeOpusPeer();
  const media = createOpusMedia({ pc, createPlayback: () => playback, createCodec: passthroughCodec });
  media.onError = (err) => errors.push(err);
  await media.negotiate("v=0");
  await media.waitReady(100);
  media.activate();
  const first = Buffer.alloc(FRAME_BYTES, 1);
  const second = Buffer.alloc(FRAME_BYTES, 2);
  emit(0, 5_000, first);
  emit(1, 5_960, Buffer.alloc(0));
  emit(2, 6_920, second);
  await media.finish({
    v: 1,
    type: "eos",
    sessionId: "00000000-0000-4000-8000-000000000001",
    offerId: "10000000-0000-4000-8000-000000000002",
    lastSeq: 2,
    lastTimestamp: 6_920,
  });
  expect(errors).toEqual([]);
  expect(playback.frames).toEqual([first, Buffer.alloc(FRAME_BYTES), second]);
  expect(playback.finished).toBe(true);
});

test("an empty packet on a new SSRC does not clear buffered media", async () => {
  const playback = createMemoryPlayback();
  const { pc, emit } = fakeOpusPeer();
  const media = createOpusMedia({ pc, createPlayback: () => playback, createCodec: passthroughCodec });
  await media.negotiate("v=0");
  await media.waitReady(100);
  media.activate();
  const first = Buffer.alloc(FRAME_BYTES, 1);
  emit(0, 5_000, first, 1);
  emit(1, 5_960, Buffer.alloc(0), 2);
  await media.finish({
    v: 1,
    type: "eos",
    sessionId: "00000000-0000-4000-8000-000000000001",
    offerId: "10000000-0000-4000-8000-000000000002",
    lastSeq: 0,
    lastTimestamp: 5_000,
  });
  expect(playback.frames).toEqual([first]);
});

test("empty Opus payload refreshes the RTP watchdog without decoding", async () => {
  const scheduler = captureScheduler();
  const playback = createMemoryPlayback();
  const errors: Error[] = [];
  const { pc, emit } = fakeOpusPeer();
  const media = createOpusMedia({ pc, createPlayback: () => playback, createCodec: passthroughCodec, latency: LATENCY_PROFILES["20-200"] });
  media.onError = (err) => errors.push(err);
  try {
    await media.negotiate("v=0");
    await media.waitReady(100);
    media.activate();
    scheduler.tick(2_500);
    emit(0, 0, Buffer.alloc(0));
    scheduler.tick(3_000);
    scheduler.tick(32_500);
    expect(errors).toEqual([]);
    expect(playback.frames).toEqual([]);
    scheduler.tick(32_501);
    expect(errors.map((err) => (err as Error & { code?: string }).code)).toEqual(["rtp_timeout"]);
  } finally {
    media.abort();
    scheduler.restore();
  }
});

test("records a reordered RTP gap without NACK or decoder loss", async () => {
  const scheduler = captureScheduler();
  const telemetry = new LatencyTelemetry({ enabled: true });
  const playback = createMemoryPlayback();
  const { pc, emit } = fakeOpusPeer();
  const media = createOpusMedia({
    pc,
    createPlayback: () => playback,
    createCodec: passthroughCodec,
    latency: LATENCY_PROFILES["20-240"],
    telemetry,
  });
  try {
    await media.negotiate("v=0");
    await media.waitReady(100);
    media.activate();
    emit(0, 0, Buffer.alloc(FRAME_BYTES, 1));
    scheduler.tick(60);
    emit(2, 1_920, Buffer.alloc(FRAME_BYTES, 2));
    scheduler.tick(60);
    scheduler.tick(70);
    emit(1, 960, Buffer.alloc(FRAME_BYTES, 1));
    scheduler.tick(80);

    const events = telemetry.snapshot();
    expect(events.filter((event) => event.event === "rtp.gap")).toEqual([
      { event: "rtp.gap", timestamp: 60, ssrc: 1, seq: 1, value: 1 },
    ]);
    expect(events.filter((event) => event.event === "nack.request")).toEqual([]);
    expect(events.filter((event) => event.event === "decode.plc" || event.event === "decode.fec")).toEqual([]);
    expect(events.filter((event) => event.event === "reorder.release" && event.detail === "loss")).toEqual([]);
  } finally {
    media.abort();
    scheduler.restore();
  }
});

test("does not recount unresolved gaps when a nearer packet hides them", async () => {
  const scheduler = captureScheduler();
  const telemetry = new LatencyTelemetry({ enabled: true });
  const playback = createMemoryPlayback();
  const { pc, emit } = fakeOpusPeer();
  const media = createOpusMedia({
    pc,
    createPlayback: () => playback,
    createCodec: passthroughCodec,
    telemetry,
  });
  try {
    await media.negotiate("v=0");
    await media.waitReady(100);
    media.activate();
    emit(0, 0, Buffer.alloc(FRAME_BYTES, 0));
    emit(5, 4_800, Buffer.alloc(FRAME_BYTES, 5));
    scheduler.tick(80);
    emit(2, 1_920, Buffer.alloc(FRAME_BYTES, 2));
    emit(3, 2_880, Buffer.alloc(FRAME_BYTES, 3));
    scheduler.tick(80);
    emit(1, 960, Buffer.alloc(FRAME_BYTES, 1));
    scheduler.tick(80);
    scheduler.tick(80);

    const events = telemetry.snapshot();
    expect(events.filter((event) => event.event === "rtp.gap")).toEqual([
      { event: "rtp.gap", timestamp: 80, ssrc: 1, seq: 1, value: 4 },
    ]);
    expect(events.filter((event) => event.event === "reorder.release" && event.detail === "loss")).toEqual([]);
  } finally {
    media.abort();
    scheduler.restore();
  }
});

test("the Opus scheduler preserves the profile NACK delay and retry cadence", async () => {
  const scheduler = captureScheduler();
  const telemetry = new LatencyTelemetry({ enabled: true });
  const firstWrite = deferred<void>();
  const gate = deferred<void>();
  let writes = 0;
  const playback: Playback = {
    aborted: false,
    async write() {
      writes += 1;
      if (writes === 1) {
        firstWrite.resolve();
        await gate.promise;
      }
    },
    async finish() {},
    abort() {},
  };
  const { pc, emit, nacks } = fakeOpusPeer({ nack: true });
  const media = createOpusMedia({
    pc,
    profile: opusProfile(true),
    createPlayback: () => playback,
    createCodec: passthroughCodec,
    telemetry,
  });
  try {
    await media.negotiate("v=0");
    await media.waitReady(100);
    media.activate();
    expect(scheduler.timers[0]?.ms).toBe(5);
    for (let seq = 0; seq < 10; seq += 1) {
      emit(seq, seq * 960, Buffer.alloc(FRAME_BYTES, seq));
    }
    emit(12, 12 * 960, Buffer.alloc(FRAME_BYTES, 12));
    scheduler.tick(80);
    await firstWrite.promise;
    for (const at of [80, 105, 130, 155, 180, 190, 195, 250, 255, 310]) {
      scheduler.tick(at);
    }
    expect(nacks.map((nack) => [...nack.lost])).toEqual([[10, 11], [10, 11], [11]]);
    expect(telemetry.snapshot().filter((event) => event.event === "nack.request")).toHaveLength(3);
  } finally {
    gate.resolve();
    media.abort();
    scheduler.restore();
  }
});

for (const name of ["20-200", "10-100"] as const) {
  test(`${name} sends the first and second NACK with its unmodified timing profile`, async () => {
    const scheduler = captureScheduler();
    const firstWrite = deferred<void>();
    const gate = deferred<void>();
    const playback: Playback = {
      aborted: false,
      async write() {
        firstWrite.resolve();
        await gate.promise;
      },
      async finish() {},
      abort() {},
    };
    const latency = LATENCY_PROFILES[name];
    const { pc, emit, nacks } = fakeOpusPeer({ nack: true });
    const media = createOpusMedia({
      pc,
      profile: { ...opusProfile(true), opusProfile: latency.name },
      createPlayback: () => playback,
      createCodec: passthroughCodec,
      latency,
    });
    try {
      await media.negotiate("v=0");
      await media.waitReady(100);
      media.activate();
      const packetCount = latency.prebufferMs / latency.frameMs;
      const frameBytes = latency.frameSamples * 4;
      for (let seq = 0; seq < packetCount; seq += 1) {
        emit(seq, seq * latency.frameSamples, Buffer.alloc(frameBytes, seq));
      }
      scheduler.tick(latency.reorderWindowMs);
      await firstWrite.promise;

      const detectedAt = latency.reorderWindowMs + latency.frameMs;
      scheduler.set(detectedAt);
      emit(packetCount + 1, (packetCount + 1) * latency.frameSamples, Buffer.alloc(frameBytes, packetCount + 1));
      scheduler.tick(detectedAt);
      const delayMs = latency.nack!.delayFrames * latency.frameMs;
      const retryMs = latency.nack!.retryFrames * latency.frameMs;
      scheduler.tick(detectedAt + delayMs);
      expect(nacks.map((nack) => [...nack.lost])).toEqual([[packetCount]]);

      scheduler.tick(detectedAt + delayMs + retryMs);
      expect(nacks.map((nack) => [...nack.lost])).toEqual([[packetCount], [packetCount]]);
    } finally {
      gate.resolve();
      media.abort();
      scheduler.restore();
    }
  });
}

test("20-200 scheduler applies the frame-based NACK policy", async () => {
  const scheduler = captureScheduler();
  const firstWrite = deferred<void>();
  const gate = deferred<void>();
  let writes = 0;
  const playback: Playback = {
    aborted: false,
    async write() {
      writes += 1;
      if (writes === 1) {
        firstWrite.resolve();
        await gate.promise;
      }
    },
    async finish() {},
    abort() {},
  };
  const { pc, emit, nacks } = fakeOpusPeer({ nack: true });
  const media = createOpusMedia({
    pc,
    profile: opusProfile(true),
    createPlayback: () => playback,
    createCodec: passthroughCodec,
    latency: { ...LATENCY_PROFILES["20-200"], nack: { ...LATENCY_PROFILES["20-200"].nack!, marginFrames: 0 } },
    targetMs: 0,
  });
  try {
    await media.negotiate("v=0");
    await media.waitReady(100);
    media.activate();
    expect(scheduler.timers[0]?.ms).toBe(5);
    for (let seq = 0; seq < 2; seq += 1) {
      emit(seq, seq * 960, Buffer.alloc(FRAME_BYTES, seq));
    }
    emit(4, 4 * 960, Buffer.alloc(FRAME_BYTES, 4));
    scheduler.tick(40);
    await firstWrite.promise;
    for (const at of [45, 65, 80, 100]) {
      scheduler.tick(at);
    }

    expect(nacks.map((nack) => [...nack.lost])).toEqual([[3]]);
  } finally {
    gate.resolve();
    media.abort();
    scheduler.restore();
  }
});

test("NACK uses the refreshed playout deadline after PLC advances the first missing sequence", async () => {
  const scheduler = captureScheduler();
  const firstWrite = deferred<void>();
  const gate = deferred<void>();
  const playback: Playback = {
    aborted: false,
    async write() {
      firstWrite.resolve();
      await gate.promise;
    },
    async finish() {},
    abort() {},
  };
  const { pc, emit, nacks } = fakeOpusPeer({ nack: true });
  const media = createOpusMedia({
    pc,
    profile: opusProfile(true),
    createPlayback: () => playback,
    createCodec: passthroughCodec,
    latency: { ...LATENCY_PROFILES["20-200"], nack: { ...LATENCY_PROFILES["20-200"].nack!, delayFrames: 0 } },
    targetMs: 0,
  });
  try {
    await media.negotiate("v=0");
    await media.waitReady(100);
    media.activate();
    for (let seq = 0; seq < 2; seq += 1) {
      emit(seq, seq * 960, Buffer.alloc(FRAME_BYTES, seq));
    }
    emit(4, 4 * 960, Buffer.alloc(FRAME_BYTES, 4));
    scheduler.tick(40);
    await firstWrite.promise;
    scheduler.tick(60);
    expect(nacks.map((nack) => [...nack.lost])).toEqual([[3]]);

    scheduler.tick(80);

    expect(nacks.map((nack) => [...nack.lost])).toEqual([[3]]);
  } finally {
    gate.resolve();
    media.abort();
    scheduler.restore();
  }
});

test("Reorder emits PLC before NACK can run at the same deadline", async () => {
  const scheduler = captureScheduler();
  const telemetry = new LatencyTelemetry({ enabled: true });
  const firstWrite = deferred<void>();
  const gate = deferred<void>();
  const playback: Playback = {
    aborted: false,
    async write() {
      firstWrite.resolve();
      await gate.promise;
    },
    async finish() {},
    abort() {},
  };
  const { pc, emit, nacks } = fakeOpusPeer({ nack: true });
  const media = createOpusMedia({
    pc,
    profile: opusProfile(true),
    createPlayback: () => playback,
    createCodec: passthroughCodec,
    latency: { ...LATENCY_PROFILES["20-280"], nack: { ...LATENCY_PROFILES["20-280"].nack!, delayFrames: 0, marginFrames: 0 } },
    targetMs: 20,
    telemetry,
  });
  try {
    await media.negotiate("v=0");
    await media.waitReady(100);
    media.activate();
    emit(0, 0, Buffer.alloc(FRAME_BYTES, 1));
    scheduler.set(80);
    emit(2, 1_920, Buffer.alloc(FRAME_BYTES, 2));
    emit(3, 2_880, Buffer.alloc(FRAME_BYTES, 3));
    scheduler.tick(80);
    await firstWrite.promise;
    scheduler.tick(90);
    expect(nacks).toHaveLength(1);
    scheduler.tick(160);
    expect(nacks).toHaveLength(1);

    const events = telemetry.snapshot();
    expect(events.filter((event) => event.event === "reorder.release" && event.detail === "loss")).toHaveLength(1);
    expect(events.filter((event) => event.event === "decode.plc")).toHaveLength(1);
    expect(events.filter((event) => event.event === "decode.fec")).toEqual([]);
  } finally {
    gate.resolve();
    media.abort();
    scheduler.restore();
  }
});

test("NACK recovery telemetry is recorded before the PLC deadline", async () => {
  const scheduler = captureScheduler();
  const telemetry = new LatencyTelemetry({ enabled: true });
  const firstWrite = deferred<void>();
  const gate = deferred<void>();
  const playback: Playback = {
    aborted: false,
    async write() {
      firstWrite.resolve();
      await gate.promise;
    },
    async finish() {},
    abort() {},
  };
  const { pc, emit, nacks } = fakeOpusPeer({ nack: true });
  const media = createOpusMedia({
    pc,
    profile: opusProfile(true),
    createPlayback: () => playback,
    createCodec: passthroughCodec,
    latency: { ...LATENCY_PROFILES["20-280"], nack: { ...LATENCY_PROFILES["20-280"].nack!, delayFrames: 0, marginFrames: 0 } },
    targetMs: 20,
    telemetry,
  });
  try {
    await media.negotiate("v=0");
    await media.waitReady(100);
    media.activate();
    emit(0, 0, Buffer.alloc(FRAME_BYTES, 1));
    scheduler.set(80);
    emit(2, 1_920, Buffer.alloc(FRAME_BYTES, 2));
    emit(3, 2_880, Buffer.alloc(FRAME_BYTES, 3));
    scheduler.tick(80);
    await firstWrite.promise;
    scheduler.tick(90);
    expect(nacks).toHaveLength(1);
    emit(1, 960, Buffer.alloc(FRAME_BYTES, 1));
    expect(telemetry.snapshot().filter((event) => event.event === "nack.recovery")).toEqual([
      { event: "nack.recovery", timestamp: 90, ssrc: 1, seq: 1 },
    ]);
    scheduler.tick(160);
    expect(nacks).toHaveLength(1);
    const events = telemetry.snapshot();
    expect(events.filter((event) => event.event === "rtp.gap")).toEqual([
      { event: "rtp.gap", timestamp: 80, ssrc: 1, seq: 1, value: 1 },
    ]);
    expect(events.filter((event) => event.event === "reorder.release" && event.detail === "loss")).toEqual([]);
    expect(events.filter((event) => event.event === "decode.plc" || event.event === "decode.fec")).toEqual([]);
  } finally {
    gate.resolve();
    media.abort();
    scheduler.restore();
  }
});

test("activation applies a pre-existing disconnected ICE state", async () => {
  const scheduler = captureScheduler();
  const playback = createMemoryPlayback();
  const errors: Error[] = [];
  const peer = fakeOpusPeer();
  const media = createOpusMedia({ pc: peer.pc, createPlayback: () => playback, createCodec: passthroughCodec });
  media.onError = (err) => errors.push(err);
  try {
    await media.negotiate("v=0");
    await media.waitReady(100);
    peer.setConnectionState("disconnected");
    media.activate();
    scheduler.tick(3_000);
    expect(errors).toEqual([]);
    scheduler.tick(5_000);
    expect(errors.map((err) => (err as Error & { code?: string }).code)).toEqual(["ice_disconnected"]);
  } finally {
    media.abort();
    scheduler.restore();
  }
});

test("activation applies a pre-existing failed ICE state immediately", async () => {
  const scheduler = captureScheduler();
  const playback = createMemoryPlayback();
  const errors: Error[] = [];
  const peer = fakeOpusPeer();
  const media = createOpusMedia({ pc: peer.pc, createPlayback: () => playback, createCodec: passthroughCodec });
  media.onError = (err) => {
    errors.push(err);
    media.abort();
  };
  try {
    await media.negotiate("v=0");
    await media.waitReady(100);
    peer.setConnectionState("failed");
    media.activate();
    expect(errors.map((err) => (err as Error & { code?: string }).code)).toEqual(["ice_failed"]);
    expect(playback.aborted).toBe(true);
  } finally {
    media.abort();
    scheduler.restore();
  }
});

test("Opus dispose removes RTP and track handlers", async () => {
  const playback = createMemoryPlayback();
  const { pc, hasRtpListener } = fakeOpusPeer();
  const media = createOpusMedia({ pc, createPlayback: () => playback, createCodec: passthroughCodec });
  await media.negotiate("v=0");
  await media.waitReady(100);
  media.activate();
  expect(hasRtpListener()).toBe(true);

  media.abort();
  media.abort();

  expect(hasRtpListener()).toBe(false);
  expect(pc.ontrack).toBeUndefined();
});

test("pending Opus media can be aborted before codec preparation", async () => {
  const playback = createMemoryPlayback();
  let closed = 0;
  let codecCreated = 0;
  const pc = {
    ontrack: undefined,
    close() {
      closed += 1;
      return Promise.resolve();
    },
  } as unknown as RTCPeerConnection;
  const media = createOpusMedia({
    pc,
    createPlayback: () => playback,
    createCodec: async () => {
      codecCreated += 1;
      throw new Error("unexpected codec creation");
    },
  });
  media.abort();
  await flush();
  expect(playback.aborted).toBe(true);
  expect(codecCreated).toBe(0);
  expect(closed).toBe(1);
  media.abort();
  expect(closed).toBe(1);
});

test("throttles failed or empty RTT stats attempts to one per 500 ms", async () => {
  const scheduler = captureScheduler();
  const playback = createMemoryPlayback();
  let calls = 0;
  const { pc } = fakeOpusPeer({ nack: true });
  Object.assign(pc, {
    async getStats() {
      calls += 1;
      return [];
    },
  });
  const media = createOpusMediaWithToc({
    pc,
    profile: opusProfile(true),
    createPlayback: () => playback,
    createCodec: passthroughCodec,
  });
  try {
    await media.negotiate("v=0");
    await media.waitReady(100);
    media.activate();
    for (const at of [0, 499, 500, 505, 510, 999]) {
      scheduler.tick(at);
    }
    await flush();
    scheduler.tick(1000);
    expect(calls).toBe(2);
  } finally {
    media.abort();
    scheduler.restore();
  }
});

test("rejects an Opus TOC that does not match the selected frame size", async () => {
  const playback = createMemoryPlayback();
  const errors: Error[] = [];
  const { pc, emit } = fakeOpusPeer();
  const media = createOpusMediaWithToc({
    pc,
    profile: opusProfile(),
    createPlayback: () => playback,
    createCodec: passthroughCodec,
    getRttMs: () => 1,
  });
  media.onError = (error) => errors.push(error);
  try {
    await media.negotiate("v=0");
    await media.waitReady(100);
    media.activate();
    emit(0, 0, Buffer.alloc(20, 0));
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ code: "invalid_media" });
    expect(errors[0]?.message).toContain("Opus TOC frame duration must be 20 ms");
  } finally {
    media.abort();
  }
});
