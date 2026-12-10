import { parse } from "sdp-transform";
import type { MediaDescription, SessionDescription } from "sdp-transform";
import { OPUS_BITRATE } from "./constants.ts";
import { SignalError } from "./errors.ts";
import { LATENCY_PROFILES, type LatencyProfileName } from "./latency-profile.ts";
import type { CodecName } from "./messages.ts";

export type SdpDirection = "sendonly" | "sendrecv" | "recvonly" | "inactive";

export interface SdpProfile {
  readonly codec: CodecName;
  readonly sdp: string;
  readonly direction: SdpDirection;
  readonly payloadType?: number;
  readonly nack: boolean;
  readonly fec: boolean;
  readonly opusProfile?: LatencyProfileName;
}

type SdpKind = "offer" | "answer";

const SECURE_RTP_PROTOCOLS = new Set([
  "UDP/TLS/RTP/SAVPF",
  "UDP/TLS/RTP/SAVP",
  "RTP/SAVPF",
  "RTP/SAVP",
]);

function invalid(kind: SdpKind, message: string): never {
  throw new SignalError(`invalid_${kind}`, `invalid ${kind}: ${message}`);
}

function parseSdp(kind: SdpKind, sdp: string): SessionDescription {
  try {
    return parse(sdp);
  } catch {
    return invalid(kind, "malformed SDP");
  }
}

function validPayloadType(payload: number): boolean {
  return Number.isInteger(payload) && payload >= 0 && payload <= 127;
}

function payloadTokens(media: MediaDescription): string[] {
  const payloads = media.payloads as unknown;
  if (Array.isArray(payloads)) {
    return payloads.map(String);
  }
  if (typeof payloads === "number") {
    return [String(payloads)];
  }
  return typeof payloads === "string" ? payloads.trim().split(/\s+/).filter(Boolean) : [];
}

function audioPayloadTypes(kind: SdpKind, media: MediaDescription): number[] {
  const tokens = payloadTokens(media);
  if (tokens.length === 0) {
    return invalid(kind, "audio media has no payload types");
  }
  if (tokens.some((token) => !/^\d+$/.test(token))) {
    return invalid(kind, "audio media has an invalid payload type");
  }
  const payloads = tokens.map(Number);
  if (payloads.some((payload) => !validPayloadType(payload))) {
    return invalid(kind, "audio media has an invalid payload type");
  }
  return payloads;
}

function numericParameter(value: string | undefined): number {
  return value !== undefined && /^\d+$/.test(value) ? Number(value) : Number.NaN;
}

function validateOpusFmtp(kind: SdpKind, media: MediaDescription, payloadType: number, frameMs: number): boolean {
  let fec = false;
  for (const fmtp of (media.fmtp ?? []).filter((entry) => entry.payload === payloadType)) {
    for (const rawParameter of fmtp.config.split(";")) {
      const parameter = rawParameter.trim();
      if (!parameter) {
        continue;
      }
      const separator = parameter.indexOf("=");
      const name = (separator < 0 ? parameter : parameter.slice(0, separator)).trim().toLowerCase();
      const rawValue = separator < 0 ? undefined : parameter.slice(separator + 1).trim();
      const value = numericParameter(rawValue);
      if (name === "ptime" && value !== frameMs) {
        invalid(kind, `Opus ptime must be ${frameMs}`);
      } else if (name === "minptime" && value !== Math.min(frameMs, 10)) {
        invalid(kind, `Opus minptime must be ${Math.min(frameMs, 10)}`);
      } else if (name === "maxptime" && (!Number.isFinite(value) || value < frameMs)) {
        invalid(kind, `Opus maxptime must be at least ${frameMs}`);
      } else if (name === "maxaveragebitrate" && (!Number.isFinite(value) || value > OPUS_BITRATE)) {
        invalid(kind, `Opus maxaveragebitrate must not exceed ${OPUS_BITRATE}`);
      } else if (name === "maxplaybackrate" && value !== 0 && value !== 48_000) {
        invalid(kind, "Opus maxplaybackrate must be 0 or 48000");
      } else if (name === "usedtx" && value !== 0) {
        invalid(kind, "Opus usedtx must be 0");
      } else if ((name === "stereo" || name === "sprop-stereo") && value !== 1) {
        invalid(kind, `Opus ${name} must be 1 when present`);
      } else if (name === "useinbandfec") {
        if (value !== 0 && value !== 1) {
          invalid(kind, "Opus useinbandfec must be 0 or 1");
        }
        if (frameMs === 5 && value !== 0) {
          invalid(kind, "Opus useinbandfec must be 0 at 5 ms");
        }
        fec = value === 1;
      }
    }
  }
  return fec;
}

function selectOpusPayload(kind: SdpKind, media: MediaDescription): number {
  const payloads = audioPayloadTypes(kind, media);
  const opusMappings = (media.rtp ?? []).filter((rtp) => rtp.codec.toLowerCase() === "opus");
  if (opusMappings.length === 0) {
    return invalid(kind, "missing Opus rtpmap");
  }
  if (opusMappings.some((rtp) => !validPayloadType(rtp.payload))) {
    return invalid(kind, "invalid Opus payload type");
  }
  const compatible = opusMappings.filter((rtp) => rtp.rate === 48_000 && rtp.encoding === 2);
  if (compatible.length === 0) {
    return invalid(kind, "Opus rtpmap must be opus/48000/2");
  }
  const selected = compatible.filter((rtp) => payloads.includes(rtp.payload));
  if (selected.length === 0) {
    return invalid(kind, "Opus payload type is not advertised in the audio m-line");
  }
  if (selected.length > 1) {
    return invalid(kind, "multiple Opus payload types are ambiguous");
  }
  return selected[0]!.payload;
}

function hasBareNack(media: MediaDescription, payloadType: number): boolean {
  return media.rtcpFb?.some((feedback) =>
    (feedback.payload === "*" || feedback.payload === payloadType)
    && feedback.type.toLowerCase() === "nack"
    && !feedback.subtype
  ) ?? false;
}

function hasDataChannel(media: MediaDescription): boolean {
  return payloadTokens(media).some((format) => format.toLowerCase() === "webrtc-datachannel")
    || media.sctpmap?.app?.toLowerCase() === "webrtc-datachannel";
}

function validateCommon(kind: SdpKind, session: SessionDescription, media: MediaDescription, requireHostCandidate = false): void {
  const iceUfrag = media.iceUfrag ?? session.iceUfrag;
  const icePwd = media.icePwd ?? session.icePwd;
  const fingerprint = media.fingerprint ?? session.fingerprint;
  if (!iceUfrag) {
    invalid(kind, "missing ICE ufrag");
  }
  if (!icePwd) {
    invalid(kind, "missing ICE pwd");
  }
  if (!fingerprint?.type || !fingerprint.hash) {
    invalid(kind, "missing DTLS fingerprint");
  }
  const hostRequired = kind === "offer" || requireHostCandidate || (media.candidates?.length ?? 0) > 0;
  if (hostRequired && !media.candidates?.some((candidate) => candidate.type.toLowerCase() === "host")) {
    invalid(kind, "missing host ICE candidate");
  }
}

function validateSdp(kind: SdpKind, codec: CodecName, sdp: string, opusProfile?: LatencyProfileName, requireHostCandidate = false): SdpProfile {
  const session = parseSdp(kind, sdp);
  if (session.version !== 0) {
    invalid(kind, "SDP version must be 0");
  }
  if (session.media.length !== 1) {
    invalid(kind, `${codec} requires exactly one media section`);
  }
  const media = session.media[0]!;
  const mediaType = typeof media.type === "string" ? media.type.toLowerCase() : "";
  if (codec === "opus" && mediaType !== "audio") {
    invalid(kind, "Opus requires one audio m-line and no other media");
  }
  if (codec === "opus") {
    const protocol = typeof media.protocol === "string" ? media.protocol.toUpperCase() : "";
    if (!SECURE_RTP_PROTOCOLS.has(protocol)) {
      invalid(kind, "Opus requires a secure RTP m-line");
    }
  }
  if (codec === "flac") {
    const protocol = typeof media.protocol === "string" ? media.protocol.toUpperCase() : "";
    if (mediaType !== "application" || !["UDP/DTLS/SCTP", "TCP/DTLS/SCTP", "DTLS/SCTP"].includes(protocol)) {
      invalid(kind, "FLAC requires one application/SCTP m-line and no other media");
    }
    if (!hasDataChannel(media)) {
      invalid(kind, "FLAC requires an SDP DataChannel");
    }
  }
  validateCommon(kind, session, media, requireHostCandidate);

  const direction = media.direction ?? session.direction ?? "sendrecv";
  if (codec === "flac") {
    return { codec, sdp, direction, nack: false, fec: false };
  }
  if (!opusProfile) {
    invalid(kind, "missing Opus profile");
  }
  const { frameMs } = LATENCY_PROFILES[opusProfile];
  const allowedDirections = kind === "offer" ? ["sendonly", "sendrecv"] : ["recvonly", "sendrecv"];
  if (!allowedDirections.includes(direction)) {
    invalid(kind, `Opus ${kind} direction must be ${allowedDirections.join(" or ")}`);
  }
  if (media.rtcpMux !== "rtcp-mux") {
    invalid(kind, "Opus requires rtcp-mux");
  }
  if (media.ptime !== frameMs) {
    invalid(kind, `Opus ptime must be ${frameMs}`);
  }
  if (media.maxptime !== undefined && (!Number.isFinite(media.maxptime) || media.maxptime < frameMs)) {
    invalid(kind, `Opus maxptime must be at least ${frameMs}`);
  }
  const payloadType = selectOpusPayload(kind, media);
  const fec = validateOpusFmtp(kind, media, payloadType, frameMs);
  return {
    codec,
    sdp,
    direction,
    payloadType,
    nack: frameMs !== 5 && hasBareNack(media, payloadType),
    fec,
    opusProfile,
  };
}

export function validateOfferSdp(codec: CodecName, sdp: string, profile: LatencyProfileName = "20-280"): SdpProfile {
  return validateSdp("offer", codec, sdp, profile);
}

export function validateAnswerSdp(
  codec: CodecName,
  offerProfile: SdpProfile,
  answerSdp: string,
  options: { requireHostCandidate?: boolean } = {},
): SdpProfile {
  if (offerProfile.codec !== codec) {
    invalid("answer", "offer and answer codecs do not match");
  }
  if (codec === "opus" && !offerProfile.opusProfile) {
    invalid("answer", "missing Opus profile in the offer");
  }
  const answer = validateSdp("answer", codec, answerSdp, offerProfile.opusProfile, options.requireHostCandidate);
  if (codec === "opus") {
    if (answer.payloadType !== offerProfile.payloadType) {
      invalid("answer", "Opus payload type does not match the offer");
    }
    if (answer.nack && !offerProfile.nack) {
      invalid("answer", "answer adds NACK that was not present in the offer");
    }
    return { ...answer, nack: answer.nack && offerProfile.nack };
  }
  return answer;
}

export function opusFmtpForProfile(profile: LatencyProfileName, browser = false): string {
  const { frameMs } = LATENCY_PROFILES[profile];
  return `minptime=${Math.min(frameMs, 10)};useinbandfec=${frameMs === 5 ? 0 : 1};stereo=1;sprop-stereo=1;maxaveragebitrate=${OPUS_BITRATE}${browser ? ";usedtx=0" : ""}`;
}
