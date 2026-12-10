import type { RTCDataChannel, RTCPeerConnection } from "werift";
import type { CastPeer } from "../shared/cast-session.ts";
import { waitDataChannelOpen } from "../shared/data-channel.ts";
import { applyOpusFmtp, waitConnected } from "../shared/peer.ts";
import { opusFmtpForProfile } from "../shared/sdp-profile.ts";
import { LATENCY_PROFILES, type LatencyProfileName } from "../shared/latency-profile.ts";
import { installUdpErrorHandlers } from "../shared/udp-errors.ts";

export interface NodeCastPeerOptions {
  readonly pc: RTCPeerConnection;
  readonly channel?: RTCDataChannel;
  readonly stopSending: () => void;
  readonly close: () => void;
  readonly opusProfile?: LatencyProfileName;
  readonly nack?: boolean;
}

export function createNodeCastPeer(options: NodeCastPeerOptions): CastPeer {
  const { pc, channel } = options;
  const offerReady = (async () => {
    const created = await pc.createOffer();
    if (options.opusProfile) {
      const sdp = applyOpusFmtp(
        created.sdp ?? "",
        opusFmtpForProfile(options.opusProfile),
        LATENCY_PROFILES[options.opusProfile].frameMs,
      );
      // RTCSessionDescription.sdp is read-only but configurable. Preserve object
      // identity because werift compares it with its cached lastCreatedOffer.
      Object.defineProperty(created, "sdp", {
        configurable: true,
        enumerable: true,
        value: sdp,
        writable: false,
      });
    }
    // werift requires the exact SDP of the latest created offer, so tune the created
    // object in place instead of passing a different offer description.
    await pc.setLocalDescription(created);
    installUdpErrorHandlers(pc);
    const description = pc.localDescription;
    if (!description) {
      throw new Error("missing local offer");
    }
    // werift drops unknown attributes when it serializes localDescription. Reapply
    // profile FMTP/ptime and bare NACK to the gathered SDP sent over control.
    if (!options.opusProfile) {
      return description.sdp;
    }
    const sdp = applyOpusFmtp(
      description.sdp,
      opusFmtpForProfile(options.opusProfile),
      LATENCY_PROFILES[options.opusProfile].frameMs,
    );
    return options.nack && LATENCY_PROFILES[options.opusProfile].frameMs !== 5 ? withOpusNack(sdp) : sdp;
  })();
  void offerReady.catch(() => undefined);
  return {
    gatherOffer: () => offerReady,
    setAnswer: (sdp) => pc.setRemoteDescription({ type: "answer", sdp }),
    waitConnected: async (timeoutMs) => {
      await waitConnected(pc, timeoutMs);
      if (channel) {
        await waitDataChannelOpen(channel, timeoutMs);
      }
    },
    stopSending: options.stopSending,
    close: options.close,
  };
}

function withOpusNack(sdp: string): string {
  const lines = sdp.split(/\r?\n/);
  const payloadType = lines
    .map((line) => /^a=rtpmap:(\d+) opus\/48000\/2/i.exec(line)?.[1])
    .find((value) => value !== undefined);
  if (!payloadType) {
    return sdp;
  }
  if (lines.some((line) => line === `a=rtcp-fb:${payloadType} nack` || line === "a=rtcp-fb:* nack")) {
    return sdp;
  }
  const rtpmapIndex = lines.findIndex((line) => line.startsWith(`a=rtpmap:${payloadType} `));
  lines.splice(rtpmapIndex + 1, 0, `a=rtcp-fb:${payloadType} nack`);
  return lines.join("\r\n");
}
