import type { CodecName, EosMessage } from "../shared/messages.ts";
import type { SdpProfile } from "../shared/sdp-profile.ts";
import type { PcmPlayer } from "./playout.ts";
import type { Playback } from "./playback.ts";

export interface MediaSession {
  readonly codec: CodecName;
  onEnd?: () => void;
  onError?: (err: Error) => void;
  negotiate(sdp: string): Promise<string>;
  waitReady(timeoutMs: number): Promise<void>;
  activate(): void;
  finish(eos?: EosMessage): Promise<void>;
  close(): void;
  abort(reason?: string): void;
}

export type MediaFactory = (codec: CodecName, profile: SdpProfile) => MediaSession;

/**
 * Shared failure path for media sessions: a closed session swallows late
 * errors, an observed one goes to `onError`, an unobserved one aborts.
 */
export function reportMediaError(err: unknown, closed: boolean, onError: ((err: Error) => void) | undefined, dispose: () => void): void {
  const error = err instanceof Error ? err : new Error(String(err));
  if (closed) {
    return;
  }
  if (onError) {
    onError(error);
    return;
  }
  dispose();
}

/**
 * §12: abort is immediate and idempotent. The player owns the playback once
 * created; before that the playback itself is the only resource to abort.
 */
export function disposePlayback(abort: boolean, player: PcmPlayer | undefined, playback: Playback | undefined): void {
  if (abort) {
    player?.abort("aborted");
    if (!player) {
      playback?.abort();
    }
    return;
  }
  player?.close();
  if (!player) {
    playback?.abort();
  }
}
