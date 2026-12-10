import {
  ExtensionProfiles,
  OpusRtpPayload,
  RTCPeerConnection,
  RtpHeader,
  RtpPacket,
  uint16Add,
  uint32Add,
  useOPUS,
  type MediaStreamTrack,
  type RTCRtpSender,
} from "werift";
import { CONNECT_TIMEOUT_MS, FRAME_CHANNELS, FRAME_MS, OPUS_FMTP, SAMPLE_RATE, type OpusFrameSize } from "./constants.ts";
import { sleep } from "./sleep.ts";
import { armUdpSockets } from "./udp.ts";

armUdpSockets();

export type OpusSendClock = {
  sequenceNumber: number;
  timestamp: number;
  payloadType: number;
  ssrc: number;
  ticks: number;
  firstPacket: boolean;
};

export function applyOpusFmtp(sdp: string, fmtp: string, frameMs?: OpusFrameSize): string {
  const newline = sdp.includes("\r\n") ? "\r\n" : "\n";
  const lines = sdp.split(/\r\n|\n/);
  const opusPts = new Set<string>();
  for (const line of lines) {
    const rtp = line.match(/^a=rtpmap:(\d+) opus\/48000/i);
    if (rtp?.[1]) {
      opusPts.add(rtp[1]);
    }
  }
  const written = new Set<string>();
  const out: string[] = [];
  for (const line of lines) {
    const rtp = line.match(/^a=rtpmap:(\d+) opus\/48000/i);
    if (rtp?.[1] && opusPts.has(rtp[1])) {
      out.push(line);
      if (!written.has(rtp[1])) {
        out.push(`a=fmtp:${rtp[1]} ${fmtp}`);
        if (frameMs !== undefined) {
          out.push(`a=ptime:${frameMs}`);
        }
        written.add(rtp[1]);
      }
      continue;
    }
    const fmtpLine = line.match(/^a=fmtp:(\d+)(?:\s|$)/i);
    if (fmtpLine?.[1] && opusPts.has(fmtpLine[1])) {
      continue;
    }
    if (frameMs !== undefined && /^a=ptime:/i.test(line)) {
      continue;
    }
    out.push(line);
  }
  return out.join(newline);
}

export function createAudioPeer(fmtp = OPUS_FMTP, options: { nack?: boolean } = {}): RTCPeerConnection {
  const codec = useOPUS({
    clockRate: SAMPLE_RATE,
    channels: FRAME_CHANNELS,
    parameters: fmtp,
  });
  if (options.nack) {
    codec.rtcpFeedback = [{ type: "nack" }];
  }
  return new RTCPeerConnection({
    pendingRtp: true,
    iceServers: [],
    codecs: {
      audio: [codec],
    },
  });
}

export function createDataPeer(): RTCPeerConnection {
  return new RTCPeerConnection({
    pendingRtp: true,
    iceServers: [],
  });
}

export async function waitConnected(
  pc: RTCPeerConnection,
  timeoutMs = CONNECT_TIMEOUT_MS,
): Promise<void> {
  if (isConnectedState(pc.connectionState)) {
    return;
  }
  if (pc.connectionState === "failed" || pc.connectionState === "closed") {
    throw new Error(pc.connectionState);
  }
  const result = await Promise.race([
    pc.connectionStateChange.watch(
      (next) => isConnectedState(next) || next === "failed" || next === "closed",
    ),
    sleep(timeoutMs).then(() => ["timeout"] as const),
  ]);
  const state = result[0];
  if (!isConnectedState(state)) {
    throw new Error(state);
  }
}

function isConnectedState(state: string): boolean {
  return state === "connected" || state === "completed";
}

export function createSendClock(
  codec: { payloadType: number; clockRate: number; mimeType: string },
  ssrc: number,
  frameMs: OpusFrameSize = FRAME_MS,
): OpusSendClock {
  if (codec.mimeType.toLowerCase() !== "audio/opus") {
    throw new Error("opus was not negotiated");
  }
  const ticks = (codec.clockRate * frameMs) / 1000;
  if (!Number.isInteger(ticks) || ticks <= 0) {
    throw new Error("invalid opus clock");
  }
  return {
    sequenceNumber: randomU16(),
    timestamp: randomU32(),
    payloadType: codec.payloadType,
    ssrc,
    ticks,
    firstPacket: true,
  };
}

export function clockFromSender(sender: RTCRtpSender, frameMs: OpusFrameSize = FRAME_MS): OpusSendClock {
  const codec = sender.codec;
  if (!codec) {
    throw new Error("opus was not negotiated");
  }
  return createSendClock(codec, sender.ssrc, frameMs);
}

export function buildOpusPacket(clock: OpusSendClock, frame: Buffer): RtpPacket {
  const header = new RtpHeader({
    payloadType: clock.payloadType,
    sequenceNumber: clock.sequenceNumber,
    timestamp: clock.timestamp,
    ssrc: clock.ssrc,
    marker: false,
    extensionProfile: ExtensionProfiles.OneByte,
  });
  header.marker = clock.firstPacket && OpusRtpPayload.isDetectedFinalPacketInSequence(header);
  return new RtpPacket(header, frame);
}

export function advanceClock(clock: OpusSendClock): void {
  clock.sequenceNumber = uint16Add(clock.sequenceNumber, 1);
  clock.timestamp = uint32Add(clock.timestamp, clock.ticks);
  clock.firstPacket = false;
}

export function writeOpusFrame(
  track: MediaStreamTrack,
  clock: OpusSendClock,
  frame: Buffer,
): void {
  track.writeRtp(buildOpusPacket(clock, frame));
  advanceClock(clock);
}

function randomU16(): number {
  const buf = new Uint16Array(1);
  crypto.getRandomValues(buf);
  return buf[0] ?? 0;
}

function randomU32(): number {
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  return buf[0] ?? 0;
}
