import {
  MAX_ERROR_TEXT,
  MAX_MESSAGE_BYTES,
  MAX_SEQ,
  MAX_TIMESTAMP,
  MAX_VOLUME,
  PCM_FORMAT,
} from "./constants.ts";
import { isRecord } from "./guards.ts";
import { SignalError } from "./errors.ts";
import { isLatencyProfileName, type LatencyProfileName } from "./latency-profile.ts";
import type {
  Capabilities,
  CodecName,
  ErrorMessage,
  HelloMessage,
  OpusCapabilities,
  OpusProfileSelection,
  ReadyMessage,
  ReplacedMessage,
  ServerMessage,
  SessionId,
  SignalMessage,
} from "./messages.ts";

const textEncoder = new TextEncoder();
const KNOWN_MESSAGE_TYPES = new Set([
  "snapshot",
  "line",
  "hello",
  "ready",
  "volume",
  "error",
  "offer",
  "answer",
  "active",
  "finished",
  "replaced",
  "eos",
]);

export function utf8Length(text: string): number {
  return textEncoder.encode(text).byteLength;
}

export function isVolumeLevel(level: unknown): level is number {
  return typeof level === "number" && Number.isInteger(level) && level >= 0 && level <= MAX_VOLUME;
}

export function isVolumeRevision(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function isVolumeSeq(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value);
}

export function isCodec(value: unknown): value is "opus" | "flac" {
  return value === "opus" || value === "flac";
}

export function makeError(
  code: string,
  message: string,
  fatal: boolean,
  id?: Partial<SessionId>,
  profile?: LatencyProfileName,
): ErrorMessage {
  return {
    v: 1,
    type: "error",
    code,
    fatal,
    message: message.slice(0, MAX_ERROR_TEXT),
    ...(id?.sessionId && id.offerId ? { sessionId: id.sessionId, offerId: id.offerId } : {}),
    ...(profile ? { profile } : {}),
  };
}

export function serializeMessage(message: ServerMessage, maxBytes = MAX_MESSAGE_BYTES): string {
  const serialized = JSON.stringify(message.type === "error"
    ? { ...message, message: message.message.slice(0, MAX_ERROR_TEXT) }
    : message);
  if (utf8Length(serialized) > maxBytes) {
    throw new SignalError("invalid_message", "message too large");
  }
  return serialized;
}

export function parseMessage(text: string): SignalMessage {
  return parseMessageValue(parseJson(text));
}

export function parseServerMessage(text: string): ServerMessage | undefined {
  return parseServerMessageValue(parseJson(text));
}

/** Forward-compat boundary parse: unknown types are ignored, known ones validated. */
export function parseServerMessageValue(value: unknown): ServerMessage | undefined {
  if (isRecord(value) && typeof value.type === "string" && !KNOWN_MESSAGE_TYPES.has(value.type)) {
    return undefined;
  }
  return parseMessageValue(value);
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new SignalError("invalid_message", "invalid message");
  }
}

export function parseMessageValue(value: unknown): SignalMessage {
  if (!isRecord(value) || typeof value.type !== "string") {
    throw new SignalError("invalid_message", "invalid message");
  }
  if (value.type === "snapshot") {
    if (!Array.isArray(value.lines) || value.lines.some((line) => typeof line !== "string")) {
      throw new SignalError("invalid_message", "invalid snapshot");
    }
    if (value.level !== undefined && !isVolumeLevel(value.level)) {
      throw new SignalError("invalid_message", "invalid snapshot");
    }
    if ((value.level === undefined) !== (value.revision === undefined) || (value.revision !== undefined && !isVolumeRevision(value.revision))) {
      throw new SignalError("invalid_message", "invalid snapshot");
    }
    return {
      type: "snapshot",
      lines: [...value.lines],
      ...(value.level === undefined ? {} : { level: value.level, revision: value.revision as number }),
    };
  }
  if (value.type === "line") {
    if (typeof value.text !== "string") {
      throw new SignalError("invalid_message", "invalid line");
    }
    return { type: "line", text: value.text };
  }
  if (value.v !== 1) {
    throw new SignalError("invalid_version", "unsupported protocol version");
  }
  if (value.type === "hello") {
    return readHello(value);
  }
  if (value.type === "ready") {
    return readReady(value);
  }
  if (value.type === "volume") {
    if (!isVolumeLevel(value.level)) {
      throw new SignalError("invalid_volume", "invalid volume", false);
    }
    if (value.revision !== undefined) {
      if (!isVolumeRevision(value.revision) || value.seq !== undefined || (value.ack !== undefined && !isVolumeSeq(value.ack))) {
        throw new SignalError("invalid_volume", "invalid volume", false);
      }
      return {
        v: 1,
        type: "volume",
        level: value.level,
        revision: value.revision,
        ...(value.ack === undefined ? {} : { ack: value.ack }),
      };
    }
    if (!isVolumeSeq(value.seq) || value.ack !== undefined) {
      throw new SignalError("invalid_volume", "invalid volume", false);
    }
    return { v: 1, type: "volume", level: value.level, seq: value.seq };
  }
  if (value.type === "error") {
    if (typeof value.code !== "string" || !value.code || typeof value.message !== "string" || typeof value.fatal !== "boolean") {
      throw new SignalError("invalid_message", "invalid error");
    }
    const id = optionalId(value);
    return {
      v: 1,
      type: "error",
      code: value.code,
      fatal: value.fatal,
      message: value.message,
      ...(isLatencyProfileName(value.profile) ? { profile: value.profile } : {}),
      ...id,
    };
  }
  const id = requiredId(value);
  if (value.type === "offer") {
    try {
      if (typeof value.sdp !== "string" || !value.sdp) {
        throw new SignalError("invalid_offer", "invalid sdp");
      }
      if (!isCodec(value.codec)) {
        throw new SignalError("unsupported_codec", "unsupported codec");
      }
      readFormat(value.format);
      const opus = readOpusSelection(value.opus, value.codec, "invalid_offer");
      return {
        v: 1,
        type: "offer",
        ...id,
        codec: value.codec,
        format: PCM_FORMAT,
        ...(opus ? { opus } : {}),
        sdp: value.sdp,
      };
    } catch (error) {
      if (error instanceof SignalError && ["invalid_offer", "unsupported_codec", "unsupported_format", "unsupported_profile"].includes(error.code)) {
        throw new SignalError(error.code, error.message, true, { scope: "session", id });
      }
      throw error;
    }
  }
  if (value.type === "answer") {
    if (typeof value.sdp !== "string" || !value.sdp || !isCodec(value.codec)) {
      throw new SignalError("invalid_message", "invalid answer");
    }
    const opus = readOpusSelection(value.opus, value.codec, "invalid_answer");
    return { v: 1, type: "answer", ...id, codec: value.codec, ...(opus ? { opus } : {}), sdp: value.sdp };
  }
  if (value.type === "active" || value.type === "finished") {
    return { v: 1, type: value.type, ...id };
  }
  if (value.type === "replaced") {
    const by = optionalReplacement(value);
    return { v: 1, type: "replaced", ...id, ...by };
  }
  if (value.type === "eos") {
    const hasSeq = value.lastSeq !== undefined;
    const hasTimestamp = value.lastTimestamp !== undefined;
    if (hasSeq !== hasTimestamp) {
      throw new SignalError("invalid_message", "invalid eos");
    }
    if (hasSeq && (!isIntegerRange(value.lastSeq, 0, MAX_SEQ) || !isIntegerRange(value.lastTimestamp, 0, MAX_TIMESTAMP))) {
      throw new SignalError("invalid_message", "invalid eos");
    }
    return {
      v: 1,
      type: "eos",
      ...id,
      ...(hasSeq ? { lastSeq: value.lastSeq as number, lastTimestamp: value.lastTimestamp as number } : {}),
    };
  }
  throw new SignalError("invalid_message", "invalid message");
}

function readHello(value: Record<string, unknown>): HelloMessage {
  const capabilities = readCapabilities(value.capabilities, "hello");
  if (value.token !== undefined && (typeof value.token !== "string" || value.token.length === 0 || utf8Length(value.token) > 256)) {
    throw new SignalError("invalid_message", "invalid hello token");
  }
  return {
    v: 1,
    type: "hello",
    capabilities,
    ...(value.token === undefined ? {} : { token: value.token as string }),
  };
}

function readReady(value: Record<string, unknown>): ReadyMessage {
  if (value.maxMessageBytes !== MAX_MESSAGE_BYTES) {
    throw new SignalError("invalid_message", "invalid ready message limit");
  }
  return {
    v: 1,
    type: "ready",
    capabilities: readCapabilities(value.capabilities, "ready"),
    maxMessageBytes: value.maxMessageBytes as number,
  };
}

function readCapabilities(value: unknown, kind: "hello" | "ready"): Capabilities {
  if (!isRecord(value) || !Array.isArray(value.codecs)) {
    throw new SignalError("invalid_message", "invalid capabilities");
  }
  const codecs = readCapabilityStrings(value.codecs, "codec");
  const opus = kind === "hello" && !codecs.includes("opus") ? undefined : readOpusCapabilities(value.opus);
  if (kind === "hello" && codecs.includes("opus") && !opus?.frameSizes) {
    throw new SignalError("invalid_message", "missing Opus frame sizes");
  }
  if (kind === "ready" && codecs.includes("opus") && !opus?.profile) {
    throw new SignalError("invalid_message", "missing Opus profile");
  }
  return { codecs, ...(opus ? { opus } : {}) };
}

function readOpusCapabilities(value: unknown): OpusCapabilities | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!isRecord(value) || !Array.isArray(value.features)) {
    throw new SignalError("invalid_message", "invalid Opus capabilities");
  }
  const features = readCapabilityStrings(value.features, "feature");
  let frameSizes: number[] | undefined;
  if (value.frameSizes !== undefined) {
    if (!Array.isArray(value.frameSizes) || value.frameSizes.length > 32 || value.frameSizes.some((item) => !Number.isInteger(item))) {
      throw new SignalError("invalid_message", "invalid Opus frame sizes");
    }
    frameSizes = [...new Set(value.frameSizes as number[])];
  }
  let profile: OpusCapabilities["profile"];
  if (value.profile !== undefined) {
    if (!isLatencyProfileName(value.profile)) {
      throw new SignalError("invalid_message", "invalid Opus profile");
    }
    profile = value.profile;
  }
  if (frameSizes === undefined && profile === undefined) {
    throw new SignalError("invalid_message", "empty Opus capabilities");
  }
  return { features, ...(frameSizes ? { frameSizes } : {}), ...(profile ? { profile } : {}) };
}

function readOpusSelection(value: unknown, codec: CodecName, errorCode: "invalid_offer" | "invalid_answer"): OpusProfileSelection | undefined {
  if (codec === "flac") {
    if (value !== undefined) {
      throw new SignalError(errorCode, "Opus profile is not valid for FLAC");
    }
    return undefined;
  }
  if (!isRecord(value) || typeof value.profile !== "string") {
    throw new SignalError(errorCode, "missing Opus profile");
  }
  if (!isLatencyProfileName(value.profile)) {
    throw new SignalError(errorCode === "invalid_offer" ? "unsupported_profile" : errorCode, "unsupported Opus profile");
  }
  return { profile: value.profile };
}

function readCapabilityStrings(values: unknown[], kind: string): string[] {
  if (values.length > 32 || values.some((value) => typeof value !== "string" || value.length === 0 || value.length > 64)) {
    throw new SignalError("invalid_message", `invalid ${kind} capabilities`);
  }
  return [...new Set(values as string[])];
}

function requiredId(value: Record<string, unknown>): SessionId {
  if (!isUuid(value.sessionId) || !isUuid(value.offerId)) {
    throw new SignalError("invalid_message", "invalid session identifiers");
  }
  return { sessionId: value.sessionId, offerId: value.offerId };
}

function optionalId(value: Record<string, unknown>): Partial<SessionId> {
  if (value.sessionId === undefined && value.offerId === undefined) {
    return {};
  }
  return requiredId(value);
}

function optionalReplacement(value: Record<string, unknown>): Pick<ReplacedMessage, "bySessionId" | "byOfferId"> {
  if (value.bySessionId === undefined && value.byOfferId === undefined) {
    return {};
  }
  if (!isUuid(value.bySessionId) || !isUuid(value.byOfferId)) {
    throw new SignalError("invalid_message", "invalid replacement identifiers");
  }
  return { bySessionId: value.bySessionId, byOfferId: value.byOfferId };
}

function readFormat(value: unknown): void {
  if (!isRecord(value) || value.sampleRate !== PCM_FORMAT.sampleRate || value.channels !== PCM_FORMAT.channels || value.bitsPerSample !== PCM_FORMAT.bitsPerSample) {
    throw new SignalError("unsupported_format", "unsupported PCM format");
  }
}

function isIntegerRange(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}
