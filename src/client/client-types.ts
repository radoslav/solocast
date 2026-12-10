import type { CodecName, VolumeUpdate } from "../shared/messages.ts";
import type { SignalMessage } from "../shared/protocol.ts";
import type { RTCPeerConnection } from "werift";
import type { LatencyTelemetry } from "../shared/latency.ts";
import type { PcmSource } from "./wav.ts";

export type ClientExit = {
  code: 0 | 1 | 2;
  reason: string;
  framesSent: number;
};

export type RunClientOptions = {
  host: string;
  port: number;
  source: PcmSource;
  codec?: CodecName;
  signal?: AbortSignal;
  volume?: number;
  authToken?: string;
  onVolume?: (update: VolumeUpdate) => void;
  onSocket?: (send: (message: SignalMessage) => void) => (() => void) | void;
  onPeerCreated?: (pc: RTCPeerConnection) => void;
  latencyTelemetry?: LatencyTelemetry;
  nack?: boolean;
};
