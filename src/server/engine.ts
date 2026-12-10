import { CONNECT_TIMEOUT_MS, FINISH_TIMEOUT_MS } from "../shared/constants.ts";
import { withTimeout } from "../shared/async.ts";
import { messageOf } from "../shared/cli.ts";
import { makeError, serializeMessage, SignalError } from "../shared/protocol.ts";
import { hasErrorCode } from "../shared/errors.ts";
import { validateOfferSdp, type SdpProfile } from "../shared/sdp-profile.ts";
import type {
  ControlMessage,
  EosMessage,
  OfferMessage,
  ReplacedMessage,
  SessionId,
} from "../shared/messages.ts";
import type { MediaFactory, MediaSession } from "./media.ts";

export interface EnginePeer {
  send(message: ControlMessage): void;
  close(): void;
}

interface Session extends SessionId {
  readonly owner: EnginePeer;
  readonly media: MediaSession;
  readonly profile: SdpProfile;
  state: "pending" | "active" | "finishing" | "finished" | "closed";
}

export interface EngineOptions {
  readonly createMedia: MediaFactory;
  readonly log?: (line: string) => void;
  readonly onIdle?: () => void;
  readonly connectTimeoutMs?: number;
  readonly finishTimeoutMs?: number;
}

function isMessageTooLarge(err: unknown): err is SignalError {
  return err instanceof SignalError && err.code === "invalid_message" && err.message === "message too large";
}

export class SessionEngine {
  private readonly createMedia: MediaFactory;
  private readonly log: (line: string) => void;
  private readonly onIdle: (() => void) | undefined;
  private readonly connectTimeoutMs: number;
  private readonly finishTimeoutMs: number;
  private active: Session | undefined;
  private pending: Session | undefined;

  constructor(options: EngineOptions) {
    this.createMedia = options.createMedia;
    this.log = options.log ?? (() => {});
    this.onIdle = options.onIdle;
    this.connectTimeoutMs = options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS;
    this.finishTimeoutMs = options.finishTimeoutMs ?? FINISH_TIMEOUT_MS;
  }

  get activeId(): string | undefined {
    return this.active?.sessionId;
  }

  get pendingId(): string | undefined {
    return this.pending?.sessionId;
  }

  get activeCodec() {
    return this.active?.media.codec;
  }

  get idle(): boolean {
    return !this.active && !this.pending;
  }

  offer(owner: EnginePeer, message: OfferMessage): void {
    let profile: SdpProfile;
    try {
      if (message.codec === "opus" && !message.opus) {
        throw new SignalError("invalid_offer", "missing Opus profile");
      }
      profile = message.codec === "opus"
        ? validateOfferSdp("opus", message.sdp, message.opus!.profile)
        : validateOfferSdp("flac", message.sdp);
    } catch (err) {
      this.send(owner, makeError("invalid_offer", messageOf(err, "invalid offer"), true, message));
      return;
    }
    let media: MediaSession;
    try {
      media = this.createMedia(message.codec, profile);
    } catch (err) {
      this.send(owner, makeError("cast_unavailable", messageOf(err, "cast unavailable"), true, message));
      return;
    }
    if (this.pending) {
      const old = this.pending;
      this.pending = undefined;
      this.closeSession(old, "replaced");
      this.send(old.owner, this.replacedMessage(old, message));
    }
    const session: Session = {
      owner,
      media,
      sessionId: message.sessionId,
      offerId: message.offerId,
      profile,
      state: "pending",
    };
    media.onEnd = () => {
      if (this.active !== session || session.state !== "active") {
        this.fail(session, new Error("unexpected media end"), "invalid_media");
        return;
      }
      session.state = "finishing";
      void this.finishSession(session);
    };
    media.onError = (err) => this.fail(session, err, hasErrorCode(err) && err.code === "invalid_media" ? "invalid_media" : "media_failed");
    this.pending = session;
    this.log(`accept offer ${session.sessionId}/${session.offerId} ${message.codec}`);
    void this.negotiate(session, message);
  }

  noteEos(owner: EnginePeer, message: EosMessage): void {
    const session = this.active;
    if (!session || session.owner !== owner || session.state !== "active" || session.sessionId !== message.sessionId || session.offerId !== message.offerId) {
      return;
    }
    if (session.media.codec !== "opus") {
      this.fail(session, new Error("JSON eos is not valid for FLAC"), "invalid_media");
      return;
    }
    session.state = "finishing";
    void this.finishSession(session, message);
  }

  drop(owner: EnginePeer): void {
    if (this.pending?.owner === owner) {
      const session = this.pending;
      this.pending = undefined;
      this.closeSession(session, "control closed");
    }
    if (this.active?.owner === owner) {
      const session = this.active;
      this.active = undefined;
      this.closeSession(session, "control closed");
      this.onIdle?.();
    }
  }

  stop(): void {
    if (this.pending) {
      const session = this.pending;
      this.pending = undefined;
      this.closeSession(session, "server stopped");
    }
    if (this.active) {
      const session = this.active;
      this.active = undefined;
      this.closeSession(session, "server stopped");
    }
  }

  private async negotiate(session: Session, message: OfferMessage): Promise<void> {
    try {
      const answer = await withTimeout(
        session.media.negotiate(message.sdp),
        this.connectTimeoutMs,
        "negotiation timeout",
        "negotiation_failed",
      );
      if (this.pending !== session || session.state !== "pending") {
        return;
      }
      const answerMessage: ControlMessage = {
        v: 1,
        type: "answer",
        sessionId: session.sessionId,
        offerId: session.offerId,
        codec: message.codec,
        ...(message.codec === "opus" ? { opus: { profile: message.opus!.profile } } : {}),
        sdp: answer,
      };
      try {
        serializeMessage(answerMessage);
      } catch (err) {
        if (isMessageTooLarge(err)) {
          throw new SignalError("invalid_answer", "answer too large");
        }
        throw err;
      }
      this.send(session.owner, answerMessage);
      await session.media.waitReady(this.connectTimeoutMs);
      if (this.pending !== session || session.state !== "pending") {
        return;
      }
      this.pending = undefined;
      const previous = this.active;
      this.active = session;
      session.state = "active";
      if (previous) {
        this.closeSession(previous, "replaced");
        this.send(previous.owner, this.replacedMessage(previous, session));
      }
      try {
        session.media.activate();
        if (session.state !== "active" || this.active !== session) {
          return;
        }
        this.send(session.owner, {
          v: 1,
          type: "active",
          sessionId: session.sessionId,
          offerId: session.offerId,
        });
        this.log(`cast started ${session.sessionId}/${session.offerId} ${session.media.codec}`);
      } catch (err) {
        this.fail(session, err instanceof Error ? err : new Error(String(err)), "media_failed");
      }
    } catch (err) {
      if (session.state === "pending") {
        this.fail(session, err instanceof Error ? err : new Error(String(err)), errorCode(err, "negotiation_failed"));
      }
    }
  }

  private async finishSession(session: Session, eos?: EosMessage): Promise<void> {
    try {
      await withTimeout(session.media.finish(eos), this.finishTimeoutMs, "finish timeout", "finish_timeout");
      if (this.active !== session || session.state !== "finishing") {
        return;
      }
      session.state = "finished";
      this.active = undefined;
      session.media.close();
      this.send(session.owner, {
        v: 1,
        type: "finished",
        sessionId: session.sessionId,
        offerId: session.offerId,
      });
      this.onIdle?.();
    } catch (err) {
      this.fail(session, err instanceof Error ? err : new Error(String(err)), errorCode(err, "playback_failed"));
    }
  }

  private fail(session: Session, err: Error, code: string): void {
    const wasKnown = this.pending === session || this.active === session;
    if (!wasKnown || session.state === "closed" || session.state === "finished") {
      return;
    }
    if (this.pending === session) {
      this.pending = undefined;
    }
    if (this.active === session) {
      this.active = undefined;
      this.onIdle?.();
    }
    this.closeSession(session, err.message);
    const wireCode = errorCode(err, code);
    this.send(session.owner, makeError(wireCode, err.message || wireCode, true, session));
  }

  private send(owner: EnginePeer, message: ControlMessage): void {
    try {
      owner.send(message);
    } catch (err) {
      if (isMessageTooLarge(err)) {
        const failed = this.sessionForMessage(message);
        if (failed) {
          const error = failed === this.pending
            ? new SignalError("invalid_answer", "answer too large")
            : err;
          this.fail(failed, error, errorCode(error, "invalid_message"));
          return;
        }
      }
      this.log(`send failed: ${messageOf(err, "unknown")}`);
      this.drop(owner);
      try {
        owner.close();
      } catch {
        // Best effort after a failed control send.
      }
    }
  }

  private sessionForMessage(message: ControlMessage): Session | undefined {
    if (!("sessionId" in message) || !("offerId" in message)) {
      return undefined;
    }
    const id = message as { sessionId?: unknown; offerId?: unknown };
    if (typeof id.sessionId !== "string" || typeof id.offerId !== "string") {
      return undefined;
    }
    return [this.pending, this.active].find((session) => session?.sessionId === id.sessionId && session?.offerId === id.offerId);
  }

  /** §4.4: `bySessionId`/`byOfferId` always occur together; `from` lost to `to`. */
  private replacedMessage(from: SessionId, to: SessionId): ReplacedMessage {
    return {
      v: 1,
      type: "replaced",
      sessionId: from.sessionId,
      offerId: from.offerId,
      bySessionId: to.sessionId,
      byOfferId: to.offerId,
    };
  }

  private closeSession(session: Session, reason: string): void {
    if (session.state === "closed") {
      return;
    }
    session.state = "closed";
    session.media.onEnd = undefined;
    session.media.onError = undefined;
    session.media.abort(reason);
  }
}

export function createEngine(options: EngineOptions): SessionEngine {
  return new SessionEngine(options);
}

const ENGINE_ERROR_CODES = new Set([
  "cast_unavailable",
  "finish_timeout",
  "ice_disconnected",
  "ice_failed",
  "invalid_media",
  "media_failed",
  "negotiation_failed",
  "playback_error",
  "playback_failed",
  "rtp_timeout",
]);

function errorCode(err: unknown, fallback: string): string {
  if (err instanceof SignalError) {
    return err.code;
  }
  return hasErrorCode(err) && ENGINE_ERROR_CODES.has(err.code) ? err.code : fallback;
}
