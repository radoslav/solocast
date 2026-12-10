import { createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { DEFAULT_BIND, DEFAULT_PORT, OFFER_TIMEOUT_MS } from "../shared/constants.ts";
import { resolveLatencyProfile, LATENCY_PROFILES } from "../shared/latency-profile.ts";
import { opusFmtpForProfile } from "../shared/sdp-profile.ts";
import { serverCapabilitiesForProfile } from "../shared/capabilities.ts";
import type { LatencyTelemetry } from "../shared/latency.ts";
import { createAudioPeer } from "../shared/peer.ts";
import { createOpusMedia } from "./audio.ts";
import { createFlacMedia } from "./flac-media.ts";
import { createEngine, type EnginePeer } from "./engine.ts";
import type { MediaFactory } from "./media.ts";
import type { PlaybackFactory } from "./playback.ts";
import { createVolume, type Volume } from "./volume.ts";
import { createControlConnection } from "./control-connection.ts";
import { LatencyDiagnostics } from "./latency-diagnostics.ts";

interface ServerOptions {
  bind?: string;
  port?: number;
  log?: (line: string) => void;
  volume?: Volume;
  createPlayback?: PlaybackFactory;
  createMedia?: MediaFactory;
  authToken?: string;
  offerTimeoutMs?: number;
  opusLatencyProfile?: string;
  latencyTelemetry?: LatencyTelemetry;
  opusLatencyDiagnostics?: boolean;
}

export async function startServer(options: ServerOptions = {}) {
  const log = options.log ?? (() => {});
  const volume = options.volume ?? createVolume();
  const opusLatencyProfile = resolveLatencyProfile(options.opusLatencyProfile);
  log(`opus latency profile ${opusLatencyProfile.name}: prebuffer=${opusLatencyProfile.prebufferMs}ms reorder=${opusLatencyProfile.reorderWindowMs}ms playback=${opusLatencyProfile.playbackLatencyMs}ms max-buffer=${opusLatencyProfile.maxBufferMs}ms rtp-idle=${opusLatencyProfile.rtpIdleTimeoutMs}ms`);
  const connections = new Set<Socket>();
  const peers = new Map<Socket, EnginePeer>();
  const readyPeers = new Set<EnginePeer>();
  const createMedia: MediaFactory = options.createMedia ?? ((codec, profile) => {
    if (codec === "flac") {
      return createFlacMedia({ profile, createPlayback: options.createPlayback });
    }
    const diagnostics = options.opusLatencyDiagnostics
      ? new LatencyDiagnostics({ profile: opusLatencyProfile.name, log })
      : undefined;
    const selectedProfile = profile.opusProfile ? LATENCY_PROFILES[profile.opusProfile] : opusLatencyProfile;
    return createOpusMedia({
      profile,
      pc: createAudioPeer(opusFmtpForProfile(selectedProfile.name), { nack: profile.nack && selectedProfile.nack !== null }),
      createPlayback: options.createPlayback,
      latency: selectedProfile,
      telemetry: options.latencyTelemetry,
      diagnostics,
    });
  });
  const engine = createEngine({
    createMedia,
    log,
    onIdle: () => log("cast ended"),
  });
  let stopped = false;
  const offerTimeoutMs = options.offerTimeoutMs ?? OFFER_TIMEOUT_MS;
  const unsubscribeVolume = volume.subscribeAccepted((level, revision, origin, seq) => {
    for (const peer of readyPeers) {
      try {
        peer.send({
          v: 1,
          type: "volume",
          level,
          revision,
          ...(peer === origin && seq !== undefined ? { ack: seq } : {}),
        });
      } catch {
        // A closed control connection is cleaned up by its socket handlers.
      }
    }
  });

  const server: Server = createServer((socket) => {
    socket.setNoDelay(true);
    connections.add(socket);
    const peer = createControlConnection(socket, {
      engine,
      volume,
      authToken: options.authToken,
      offerTimeoutMs,
      serverCapabilities: serverCapabilitiesForProfile(opusLatencyProfile.name),
      onReady: (readyPeer) => {
        readyPeers.add(readyPeer);
      },
      onDispose: (disposedPeer) => {
        readyPeers.delete(disposedPeer);
        peers.delete(socket);
        connections.delete(socket);
      },
    });
    peers.set(socket, peer);
  });

  const bind = options.bind ?? DEFAULT_BIND;
  const port = options.port ?? DEFAULT_PORT;
  let address: AddressInfo;
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, bind, () => {
        server.off("error", reject);
        resolve();
      });
    });
    const listeningAddress = server.address();
    if (!listeningAddress || typeof listeningAddress === "string") {
      throw new Error("missing listen address");
    }
    address = listeningAddress;
  } catch (err) {
    unsubscribeVolume();
    engine.stop();
    for (const socket of connections) {
      socket.destroy();
    }
    connections.clear();
    peers.clear();
    readyPeers.clear();
    if (server.listening) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    throw err;
  }
  log(`audio port ${address.port}`);

  return {
    port: address.port,
    volume,
    engine,
    serverCapabilities: serverCapabilitiesForProfile(opusLatencyProfile.name),
    async stop() {
      if (stopped) {
        return;
      }
      stopped = true;
      unsubscribeVolume();
      engine.stop();
      for (const socket of connections) {
        socket.destroy();
      }
      connections.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export type RunningServer = Awaited<ReturnType<typeof startServer>>;
