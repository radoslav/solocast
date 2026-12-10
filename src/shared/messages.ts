import type { LatencyProfileName } from "./latency-profile.ts";

export type CodecName = "opus" | "flac";

export interface OpusCapabilities {
  readonly frameSizes?: number[];
  readonly profile?: LatencyProfileName;
  readonly features: string[];
}

export interface OpusProfileSelection {
  readonly profile: LatencyProfileName;
}

export interface PcmFormat {
  readonly sampleRate: 48000;
  readonly channels: 2;
  readonly bitsPerSample: 16;
}

export interface SessionId {
  readonly sessionId: string;
  readonly offerId: string;
}

export interface Capabilities {
  readonly codecs: string[];
  readonly opus?: OpusCapabilities;
}

export interface HelloMessage {
  readonly v: 1;
  readonly type: "hello";
  readonly capabilities: Capabilities;
  readonly token?: string;
}

export interface ReadyMessage {
  readonly v: 1;
  readonly type: "ready";
  readonly capabilities: Capabilities;
  readonly maxMessageBytes: number;
}

export interface OfferMessage extends SessionId {
  readonly v: 1;
  readonly type: "offer";
  readonly codec: CodecName;
  readonly format: PcmFormat;
  readonly opus?: OpusProfileSelection;
  readonly sdp: string;
}

export interface AnswerMessage extends SessionId {
  readonly v: 1;
  readonly type: "answer";
  readonly codec: CodecName;
  readonly opus?: OpusProfileSelection;
  readonly sdp: string;
}

export interface ActiveMessage extends SessionId {
  readonly v: 1;
  readonly type: "active";
}

export interface EosMessage extends SessionId {
  readonly v: 1;
  readonly type: "eos";
  readonly lastSeq?: number;
  readonly lastTimestamp?: number;
}

export interface ReplacedMessage extends SessionId {
  readonly v: 1;
  readonly type: "replaced";
  readonly bySessionId?: string;
  readonly byOfferId?: string;
}

export interface FinishedMessage extends SessionId {
  readonly v: 1;
  readonly type: "finished";
}

export interface ErrorMessage extends Partial<SessionId> {
  readonly v: 1;
  readonly type: "error";
  readonly code: string;
  readonly fatal: boolean;
  readonly message: string;
  readonly profile?: LatencyProfileName;
}

export type VolumeMessage = VolumeCommandMessage | VolumeStateMessage;

export interface VolumeCommandMessage {
  readonly v: 1;
  readonly type: "volume";
  readonly level: number;
  readonly seq: number;
  readonly revision?: never;
  readonly ack?: never;
}

export interface VolumeUpdate {
  readonly level: number;
  readonly revision: number;
  readonly ack?: number;
}

export interface VolumeStateMessage extends VolumeUpdate {
  readonly v: 1;
  readonly type: "volume";
  readonly seq?: never;
}

export interface StatusSnapshot {
  readonly type: "snapshot";
  readonly lines: string[];
  readonly level?: number;
  readonly revision?: number;
}

export interface StatusLine {
  readonly type: "line";
  readonly text: string;
}

export type ControlMessage =
  | HelloMessage
  | ReadyMessage
  | OfferMessage
  | AnswerMessage
  | ActiveMessage
  | EosMessage
  | ReplacedMessage
  | FinishedMessage
  | ErrorMessage
  | VolumeMessage;
export type StatusMessage = StatusSnapshot | StatusLine;
export type SignalMessage = ControlMessage | StatusMessage;
export type ServerMessage = SignalMessage;
