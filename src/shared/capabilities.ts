import { MAX_MESSAGE_BYTES, OPUS_FRAME_SIZES } from "./constants.ts";
import { opusFrameMs, DEFAULT_LATENCY_PROFILE_NAME, type LatencyProfileName } from "./latency-profile.ts";
import type { Capabilities, ReadyMessage } from "./messages.ts";

export function serverCapabilitiesForProfile(profile: LatencyProfileName): Capabilities {
  return {
    codecs: ["opus", "flac"],
    opus: { profile, features: ["nack", "fec"] },
  };
}

export const SERVER_CAPABILITIES: Capabilities = serverCapabilitiesForProfile(DEFAULT_LATENCY_PROFILE_NAME);

export function negotiateCapabilities(client: Capabilities, server: Capabilities): Capabilities {
  const requestedOpus = client.codecs.includes("opus") && server.codecs.includes("opus");
  const codecs = server.codecs.filter((codec) => client.codecs.includes(codec));
  const profile = requestedOpus ? server.opus?.profile : undefined;
  if (profile && codecs.includes("opus")) {
    const supportedFrames = client.opus?.frameSizes ?? [];
    if (!supportedFrames.includes(opusFrameMs(profile))) {
      const opusIndex = codecs.indexOf("opus");
      codecs.splice(opusIndex, 1);
    }
  }
  const features = server.opus?.features.filter((feature) => client.opus?.features.includes(feature)) ?? [];
  return {
    codecs,
    ...(profile ? { opus: { profile, features } } : {}),
  };
}

export function makeReady(capabilities: Capabilities): ReadyMessage {
  return {
    v: 1,
    type: "ready",
    capabilities,
    maxMessageBytes: MAX_MESSAGE_BYTES,
  };
}

export function clientCapabilities(codec: "opus" | "flac", nack = true): Capabilities {
  return {
    codecs: [codec],
    ...(codec === "opus" ? { opus: { frameSizes: [...OPUS_FRAME_SIZES], features: [...(nack ? ["nack"] : []), "fec"] } } : {}),
  };
}
