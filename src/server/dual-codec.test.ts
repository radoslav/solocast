import { describe, expect, test } from "vitest";
import { runClient } from "../client/run.ts";
import { FRAME_BYTES, PCM_FORMAT } from "../shared/constants.ts";
import { LatencyTelemetry } from "../shared/latency.ts";
import { LATENCY_PROFILES } from "../shared/latency-profile.ts";
import { dropNthRtp, fakeVolume, impairRtp, memorySinks, pcmSequence, pcmSource, waitFor } from "../test/fixtures.ts";
import { startServer } from "./listen.ts";
import { createOpusMedia } from "./audio.ts";
import { createAudioPeer } from "../shared/peer.ts";
import { opusFmtpForProfile } from "../shared/sdp-profile.ts";
import type { MediaFactory } from "./media.ts";

function pcmFrames(count: number): Buffer[] {
  return pcmSequence(count, (frame, offset) => ((frame * 1000 + offset * 7) % 60_000) - 30_000);
}

describe("Node dual-codec integration", () => {
  test("FLAC DataChannel delivers exact PCM and waits for drain", async () => {
    const { sinks, createPlayback } = memorySinks();
    const server = await startServer({
      bind: "127.0.0.1",
      port: 0,
      volume: fakeVolume(),
      createPlayback,
    });
    try {
      const frames = pcmFrames(10);
      const result = await runClient({
        host: "127.0.0.1",
        port: server.port,
        source: pcmSource(frames),
        codec: "flac",
      });
      expect(result).toMatchObject({ code: 0, reason: "eos", framesSent: frames.length });
      expect(sinks).toHaveLength(1);
      expect(sinks[0]?.finished).toBe(true);
      expect(sinks[0]?.aborted).toBe(false);
      expect(Buffer.concat(sinks[0]?.frames ?? [])).toEqual(Buffer.concat(frames));
    } finally {
      await server.stop();
    }
  }, 30_000);

  test("Opus RTP completes through active/eos/finished", async () => {
    const { sinks, createPlayback } = memorySinks();
    const telemetry = new LatencyTelemetry({ enabled: true });
    const server = await startServer({
      bind: "127.0.0.1",
      port: 0,
      volume: fakeVolume(),
      createPlayback,
      latencyTelemetry: telemetry,
    });
    try {
      const frames = pcmFrames(8);
      const result = await runClient({
        host: "127.0.0.1",
        port: server.port,
        source: pcmSource(frames),
        codec: "opus",
        latencyTelemetry: telemetry,
      });
      expect(result).toMatchObject({ code: 0, reason: "eos", framesSent: frames.length });
      expect(sinks).toHaveLength(1);
      expect(sinks[0]?.finished).toBe(true);
      expect(sinks[0]?.frames.length).toBeGreaterThan(0);
      expect(Buffer.concat(sinks[0]?.frames ?? []).length % FRAME_BYTES).toBe(0);
      const events = new Set(telemetry.snapshot().map((event) => event.event));
      for (const event of ["capture.read", "encode", "rtp.send", "rtp.receive", "decode", "enqueue", "playback.write", "playback.drain"]) {
        expect(events).toContain(event);
      }
    } finally {
      await server.stop();
    }
  }, 30_000);

  for (const opusLatencyProfile of ["20-280", "20-240"] as const) {
    test(`NACK recovers a dropped Opus packet before playout with ${opusLatencyProfile}`, async () => {
      const { sinks, createPlayback } = memorySinks();
      const telemetry = new LatencyTelemetry({ enabled: true, capacity: 16_384 });
      const createMedia: MediaFactory = (codec, profile) => {
        if (codec !== "opus") {
          throw new Error("Opus-only test media factory");
        }
        const latency = LATENCY_PROFILES[opusLatencyProfile];
        return createOpusMedia({
          profile,
          pc: createAudioPeer(opusFmtpForProfile(latency.name, true), { nack: profile.nack }),
          createPlayback,
          latency,
          telemetry,
          getRttMs: () => 1,
        });
      };
      const server = await startServer({
        bind: "127.0.0.1",
        port: 0,
        volume: fakeVolume(),
        createMedia,
        opusLatencyProfile,
        latencyTelemetry: telemetry,
      });
      try {
        const frames = pcmFrames(40);
        let nacks = 0;
        let dropped = false;
        let attempts: number[] = [];
        const result = await runClient({
          host: "127.0.0.1",
          port: server.port,
          source: pcmSource(frames),
          codec: "opus",
          onPeerCreated(pc) {
            const sender = pc.getTransceivers()[0]?.sender;
            if (!sender) {
              throw new Error("missing Opus sender");
            }
            attempts = dropNthRtp(sender.transport, 30, () => {
              dropped = true;
            });
            sender.onGenericNack.subscribe(() => {
              nacks += 1;
            });
          },
        });
        expect(result).toMatchObject({ code: 0, reason: "eos", framesSent: frames.length });
        expect(dropped).toBe(true);
        expect(nacks).toBeGreaterThan(0);
        const droppedSeq = attempts[29];
        expect(droppedSeq).toBeDefined();
        expect(attempts.slice(30)).toContain(droppedSeq);
        expect(Buffer.concat(sinks[0]?.frames ?? []).length).toBe(Buffer.concat(frames).length);
        const events = telemetry.snapshot();
        expect(events.some((event) => event.event === "nack.request")).toBe(true);
        expect(events.some((event) => event.event === "nack.recovery")).toBe(true);
      } finally {
        await server.stop();
      }
    }, 30_000);
  }

  test("wifi survives deterministic Wi-Fi jitter and 2% loss without backlog or session failure", async () => {
    const { sinks, createPlayback } = memorySinks();
    const telemetry = new LatencyTelemetry({ enabled: true, capacity: 16_384 });
    const server = await startServer({
      bind: "127.0.0.1",
      port: 0,
      volume: fakeVolume(),
      createPlayback,
      opusLatencyProfile: "20-240",
      latencyTelemetry: telemetry,
    });
    try {
      const frames = pcmFrames(150);
      let impairment: ReturnType<typeof impairRtp> | undefined;
      const jitter = [0, 30, 5, 25, 10, 20, 0, 15];
      const result = await runClient({
        host: "127.0.0.1",
        port: server.port,
        source: pcmSource(frames),
        codec: "opus",
        nack: false,
        latencyTelemetry: telemetry,
        onPeerCreated(pc) {
          const sender = pc.getTransceivers()[0]?.sender;
          if (!sender) {
            throw new Error("missing Opus sender");
          }
          impairment = impairRtp(sender.transport, {
            delayMs: (attempt) => jitter[(attempt - 1) % jitter.length] ?? 0,
            dropAttempts: new Set([50, 51, 100]),
          });
        },
      });

      expect(result).toMatchObject({ code: 0, reason: "eos", framesSent: frames.length });
      expect(impairment?.dropped).toEqual([50, 51, 100]);
      expect(impairment?.attempts).toBeGreaterThanOrEqual(frames.length);
      expect(sinks[0]?.finished).toBe(true);
      expect(sinks[0]?.aborted).toBe(false);
      expect(sinks[0]?.frames.length).toBeGreaterThan(0);

      const events = telemetry.snapshot();
      const recovery = events.findIndex((event) => event.event === "decode.fec" || event.event === "decode.plc");
      expect(recovery).toBeGreaterThanOrEqual(0);
      expect(events.slice(recovery).some((event) => event.event === "playback.write")).toBe(true);
      const queueEvents = events.filter((event) =>
        (event.event === "enqueue" || event.event === "playback.write") && event.queueMs !== undefined,
      );
      expect(queueEvents.length).toBeGreaterThan(0);
      for (const event of queueEvents) {
        expect(event.queueMs).toBeLessThanOrEqual(LATENCY_PROFILES["20-240"].maxBufferMs);
      }
      for (const event of events.filter((event) => event.event === "resync")) {
        expect([0, LATENCY_PROFILES["20-240"].prebufferMs]).toContain(event.queueMs);
      }
    } finally {
      await server.stop();
    }
  }, 30_000);

  for (const diagnosticsEnabled of [true, false]) {
    test(`latency diagnostics is ${diagnosticsEnabled ? "enabled per Opus session" : "absent by default"}`, async () => {
      const logs: string[] = [];
      const { createPlayback } = memorySinks();
      const server = await startServer({
        bind: "127.0.0.1",
        port: 0,
        log: (line) => logs.push(line),
        volume: fakeVolume(),
        createPlayback,
        opusLatencyProfile: "20-240",
        opusLatencyDiagnostics: diagnosticsEnabled,
      });
      try {
        const frames = pcmFrames(20);
        const result = await runClient({
          host: "127.0.0.1",
          port: server.port,
          source: pcmSource(frames),
          codec: "opus",
          nack: !diagnosticsEnabled,
          onPeerCreated(pc) {
            if (!diagnosticsEnabled) {
              return;
            }
            const sender = pc.getTransceivers()[0]?.sender;
            if (!sender) {
              throw new Error("missing Opus sender");
            }
            dropNthRtp(sender.transport, 6);
          },
        });
        expect(result).toMatchObject({ code: 0, reason: "eos", framesSent: frames.length });

        const reports = logs.filter((line) => line.startsWith("latency opus 20-240"));
        if (!diagnosticsEnabled) {
          expect(reports).toEqual([]);
          return;
        }
        const negotiationReports = reports.filter((line) => line.includes(" negotiation "));
        expect(negotiationReports).toEqual([
          "latency opus 20-240 negotiation nackNegotiated=0 offerFec=1 answerFec=1",
        ]);
        const finalReports = reports.filter((line) => line.includes("final=true"));
        expect(finalReports).toHaveLength(1);
        for (const field of ["window=", "rtp=", "rtpIdleMs=", "gapSeq=", "writes=", "rebuffer=", "drop=", "dropMs=", "resync=", "reorderResync=", "reorderResyncLast=", "lossEmitted=", "plc=", "fec=", "nackReq=", "nackSeq=", "nackRec=", "qLastMs=", "qMaxMs=", "drainAvgMs=", "drainMaxMs=", "rateLast=", "rateMin=", "rateMax="]) {
          expect(finalReports[0]).toContain(field);
        }
        const recovered = reports.reduce((total, line) => {
          const plc = Number(/(?:^| )plc=(\d+)(?: |$)/.exec(line)?.[1] ?? 0);
          const fec = Number(/(?:^| )fec=(\d+)(?: |$)/.exec(line)?.[1] ?? 0);
          return total + plc + fec;
        }, 0);
        expect(recovered).toBeGreaterThan(0);
        expect(reports.join("\n")).not.toContain("telemetryLost");
      } finally {
        await server.stop();
      }
    }, 30_000);
  }

  test("FLAC does not create Opus latency diagnostics", async () => {
    const logs: string[] = [];
    const { sinks, createPlayback } = memorySinks();
    const server = await startServer({
      bind: "127.0.0.1",
      port: 0,
      log: (line) => logs.push(line),
      volume: fakeVolume(),
      createPlayback,
      opusLatencyDiagnostics: true,
    });
    try {
      const frames = pcmFrames(5);
      const result = await runClient({ host: "127.0.0.1", port: server.port, source: pcmSource(frames), codec: "flac" });

      expect(result).toMatchObject({ code: 0, reason: "eos", framesSent: frames.length });
      expect(sinks[0]?.finished).toBe(true);
      expect(logs.filter((line) => line.startsWith("latency opus "))).toEqual([]);
    } finally {
      await server.stop();
    }
  }, 30_000);

  test("ready FLAC session replaces active Opus across transports", async () => {
    const { sinks, createPlayback } = memorySinks();
    const server = await startServer({
      bind: "127.0.0.1",
      port: 0,
      volume: fakeVolume(),
      createPlayback,
    });
    try {
      const repeating = pcmFrames(20);
      const endless = pcmSource(repeating, { repeat: true });
      const first = runClient({ host: "127.0.0.1", port: server.port, source: endless, codec: "opus" });
      await waitFor(() => (sinks[0]?.frames.length ?? 0) > 0, 10_000);
      const second = runClient({ host: "127.0.0.1", port: server.port, source: pcmSource(pcmFrames(6)), codec: "flac" });
      expect(await first).toMatchObject({ code: 2, reason: "replaced" });
      expect(await second).toMatchObject({ code: 0, reason: "eos" });
      expect(sinks[0]?.aborted).toBe(true);
      expect(sinks[1]?.finished).toBe(true);
    } finally {
      await server.stop();
    }
  }, 30_000);

  test("PCM format remains fixed", () => {
    expect(PCM_FORMAT).toEqual({ sampleRate: 48_000, channels: 2, bitsPerSample: 16 });
  });
});
