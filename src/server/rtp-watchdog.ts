export const RTP_INITIAL_TIMEOUT_MS = 3_000;
export const RTP_IDLE_TIMEOUT_MS = 2_000;
export const ICE_DISCONNECTED_GRACE_MS = 5_000;

export type RtpWatchdogIceState = "new" | "checking" | "connecting" | "connected" | "completed" | "disconnected" | "failed" | "closed";
export type RtpWatchdogErrorCode = "rtp_timeout" | "ice_disconnected" | "ice_failed";
export type RtpWatchdogError = Error & { readonly code: RtpWatchdogErrorCode };

export interface RtpWatchdogOptions {
  readonly onError: (err: RtpWatchdogError) => void;
  readonly idleTimeoutMs?: number;
}

export class RtpWatchdog {
  private readonly onError: (err: RtpWatchdogError) => void;
  private readonly idleTimeoutMs: number;
  private running = false;
  private startedAt = 0;
  private lastRtpAt: number | undefined;
  private disconnectedAt: number | undefined;
  private reported = false;

  constructor(options: RtpWatchdogOptions) {
    this.onError = options.onError;
    const idleTimeoutMs = options.idleTimeoutMs ?? RTP_IDLE_TIMEOUT_MS;
    if (!Number.isFinite(idleTimeoutMs) || idleTimeoutMs <= 0) {
      throw new RangeError("idleTimeoutMs must be a positive finite number");
    }
    this.idleTimeoutMs = idleTimeoutMs;
  }

  start(atMs: number): void {
    this.running = true;
    this.startedAt = atMs;
    this.lastRtpAt = undefined;
    this.disconnectedAt = undefined;
    this.reported = false;
  }

  onRtp(atMs: number): void {
    if (!this.running || this.reported) {
      return;
    }
    this.lastRtpAt = atMs;
  }

  onIceState(state: RtpWatchdogIceState, atMs: number): void {
    if (!this.running || this.reported) {
      return;
    }
    if (state === "failed" || state === "closed") {
      this.fail("ice_failed", `WebRTC ${state}`);
      return;
    }
    if (state === "disconnected") {
      this.disconnectedAt ??= atMs;
      return;
    }
    this.disconnectedAt = undefined;
  }

  tick(atMs: number): void {
    if (!this.running || this.reported) {
      return;
    }
    if (this.disconnectedAt !== undefined) {
      if (atMs - this.disconnectedAt < ICE_DISCONNECTED_GRACE_MS) {
        return;
      }
      if (this.lastRtpAt === undefined || atMs - this.lastRtpAt > this.idleTimeoutMs) {
        this.fail("ice_disconnected", "WebRTC disconnected without RTP");
      }
      return;
    }
    if (this.lastRtpAt === undefined) {
      if (atMs - this.startedAt >= RTP_INITIAL_TIMEOUT_MS) {
        this.fail("rtp_timeout", "Initial RTP timeout");
      }
      return;
    }
    if (atMs - this.lastRtpAt > this.idleTimeoutMs) {
      this.fail("rtp_timeout", "RTP idle timeout");
    }
  }

  rtpIdleMs(atMs: number): number | undefined {
    return this.lastRtpAt === undefined ? undefined : Math.max(0, atMs - this.lastRtpAt);
  }

  stop(): void {
    this.running = false;
    this.startedAt = 0;
    this.lastRtpAt = undefined;
    this.disconnectedAt = undefined;
    this.reported = false;
  }

  private fail(code: RtpWatchdogErrorCode, message: string): void {
    this.reported = true;
    this.onError(Object.assign(new Error(message), { code }));
  }
}

export function createRtpWatchdog(options: RtpWatchdogOptions): RtpWatchdog {
  return new RtpWatchdog(options);
}
