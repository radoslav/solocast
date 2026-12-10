import type { CastPeer } from "../shared/cast-session.ts";
import type { CodecName } from "../shared/messages.ts";
import type { RTCPeerConnection } from "werift";

export interface LastRtp {
  readonly seq: number;
  readonly timestamp: number;
}

export interface ClientMedia {
  readonly codec: CodecName;
  readonly peer: CastPeer;
  readonly pc: RTCPeerConnection;
  sendPcm(frame: Buffer): Promise<void>;
  /** Accounts for capture frames intentionally omitted before the next packet. */
  skipDroppedFrames?(count: number): void;
  lastRtp(): LastRtp | undefined;
  finalize?(): Promise<void>;
  close(): Promise<void>;
}
