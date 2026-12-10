import { createCastSession, type CastSession, type CastTimers } from "../../shared/cast-session.ts";
import { FLAC_CHANNEL_LABEL, FLAC_CHANNEL_PROTOCOL } from "../../shared/constants.ts";
import type { DataChannelLike } from "../../shared/data-channel.ts";
import { parseMessageValue, serializeMessage } from "../../shared/message-parser.ts";
import type { CodecName, ServerMessage } from "../../shared/messages.ts";
import type { LatencyProfileName } from "../../shared/latency-profile.ts";
import {
  createFlacCapture,
  type BrowserFlacCapture,
  type FlacCaptureFactory,
} from "./flac-capture.ts";
import { BrowserCastPeer, limitBrowserBitrate, type BrowserPeer } from "./browser-peer.ts";
import { stopTracks } from "./devices.ts";

export type { BrowserPeer } from "./browser-peer.ts";

export type BrowserSocket = {
  readyState: number;
  send(data: string): void;
};

export type BrowserCastStart = {
  track: { contentHint?: string };
  stream: object;
  socket: BrowserSocket;
  codec?: CodecName;
  opusProfile?: LatencyProfileName;
};

export interface BrowserCast {
  readonly state: CastSession["state"];
  readonly peer: BrowserPeer | null;
  start(input: BrowserCastStart): Promise<void>;
  stop(): Promise<void>;
  abort(): void;
  onMessage(frame: unknown): void;
  onSocketClose(): void;
}

type SessionContext = {
  readonly peer: BrowserPeer;
  readonly session: CastSession;
  readonly stream: object;
  readonly channel?: DataChannelLike;
  readonly capture?: BrowserFlacCapture;
  closed: boolean;
  abortRequested: boolean;
  finishPromise?: Promise<void>;
};

export interface BrowserCastOptions {
  PeerConnection: new (config: { iceServers: never[] }) => BrowserPeer;
  timers: CastTimers;
  createFlacCapture?: FlacCaptureFactory;
  onError?: (error: Error) => void;
}

export class BrowserCastController implements BrowserCast {
  private readonly PeerConnection: BrowserCastOptions["PeerConnection"];
  private readonly timers: CastTimers;
  private readonly captureFactory: FlacCaptureFactory;
  private readonly onError: ((error: Error) => void) | undefined;
  private readonly sessions = new Map<string, SessionContext>();
  private latest: SessionContext | null = null;

  constructor(options: BrowserCastOptions) {
    this.PeerConnection = options.PeerConnection;
    this.timers = options.timers;
    this.captureFactory = options.createFlacCapture ?? createFlacCapture;
    this.onError = options.onError;
  }

  get state(): CastSession["state"] {
    return this.latest?.session.state ?? "idle";
  }

  get peer(): BrowserPeer | null {
    return this.latest?.peer ?? null;
  }

  async start(input: BrowserCastStart): Promise<void> {
    const codec = input.codec ?? "opus";
    const current = new this.PeerConnection({ iceServers: [] });
    let context: SessionContext | undefined;
    let channel: DataChannelLike | undefined;
    try {
      if (codec === "flac") {
        if (!current.createDataChannel) {
          throw new Error("DataChannel is unavailable");
        }
        channel = current.createDataChannel(FLAC_CHANNEL_LABEL, {
          ordered: true,
          protocol: FLAC_CHANNEL_PROTOCOL,
        });
      } else {
        current.addTransceiver(input.track, { direction: "sendonly", streams: [input.stream] });
      }

      let capture: BrowserFlacCapture | undefined;
      const next = createCastSession({
        peer: new BrowserCastPeer({
          peer: current,
          codec,
          opusProfile: input.opusProfile,
          stream: input.stream,
          channel,
          timers: this.timers,
          prepareCapture: () => capture?.prepare(),
          close: () => {
            if (context) {
              this.closeContext(context);
            } else {
              stopTracks(input.stream);
              channel?.close();
              current.close();
            }
          },
        }),
        sender: {
          get open() {
            return input.socket.readyState === 1;
          },
          send(message) {
            input.socket.send(serializeMessage(message));
          },
        },
        timers: this.timers,
        codec,
        opusProfile: input.opusProfile,
      });
      if (channel) {
        capture = this.captureFactory({
          stream: input.stream,
          channel,
          onError: (error) => {
            if (context) {
              this.captureFailed(context, error);
            }
          },
        });
      }
      context = {
        peer: current,
        session: next,
        stream: input.stream,
        channel,
        capture,
        closed: false,
        abortRequested: false,
      };
      this.sessions.set(sessionKey(next), context);
      this.latest = context;

      if (codec === "opus") {
        await limitBrowserBitrate(current);
      }
      if (context.closed) {
        if (context.abortRequested) {
          return;
        }
        throw new Error("cast ended");
      }
      await next.start();
      if (context.closed) {
        if (context.abortRequested) {
          return;
        }
        throw new Error("cast ended");
      }
      if (codec === "flac") {
        await capture?.start();
      }
      if (context.closed) {
        if (context.abortRequested) {
          return;
        }
        throw new Error("cast ended");
      }
    } catch (err) {
      if (context) {
        if (!context.closed) {
          context.session.abort();
          this.closeContext(context);
        }
        if (context.abortRequested) {
          return;
        }
      } else {
        stopTracks(input.stream);
        try {
          channel?.close();
        } catch {
          // Continue with peer cleanup.
        }
        current.close();
      }
      throw err;
    }
  }

  async stop(): Promise<void> {
    let context = this.latest && !this.latest.closed ? this.latest : undefined;
    if (!context) {
      context = [...this.sessions.values()].at(-1);
    }
    if (!context || context.closed || context.session.state === "done") {
      return;
    }
    if (context.finishPromise) {
      return context.finishPromise;
    }
    if (context.session.state !== "casting") {
      this.abortContext(context);
      return;
    }
    const active = context;
    active.finishPromise = active.session.codec === "flac"
      ? active.session.finish({
          finalize: () => {
            if (!active.capture) {
              throw new Error("missing FLAC capture");
            }
            return active.capture.finish();
          },
        })
      : active.session.finish({ hold: true });
    return active.finishPromise;
  }

  abort(): void {
    for (const context of [...this.sessions.values()]) {
      this.abortContext(context);
    }
    if (this.latest) {
      this.abortContext(this.latest);
    }
  }

  onMessage(frame: unknown): void {
    const message = narrowServerMessage(frame);
    if (!message) {
      return;
    }
    if (message.type === "error" && message.sessionId === undefined) {
      for (const context of [...this.sessions.values()]) {
        this.deliver(context, message);
      }
      return;
    }
    const key = messageKey(message);
    if (!key) {
      return;
    }
    const context = this.sessions.get(key);
    if (context) {
      this.deliver(context, message);
    }
  }

  onSocketClose(): void {
    this.abort();
  }

  private closeContext(context: SessionContext): void {
    if (context.closed) {
      return;
    }
    context.closed = true;
    this.sessions.delete(sessionKey(context.session));
    try {
      context.capture?.abort();
    } catch {
      // Cleanup must continue after an audio implementation failure.
    }
    stopTracks(context.stream);
    try {
      context.channel?.close();
    } catch {
      // The peer close below also closes its channels.
    }
    context.peer.close();
  }

  private abortContext(context: SessionContext): void {
    if (context.closed) {
      return;
    }
    context.abortRequested = true;
    context.session.abort();
    this.closeContext(context);
  }

  private captureFailed(context: SessionContext, error: Error): void {
    if (context.closed) {
      return;
    }
    const wasCasting = context.session.state === "casting";
    context.session.abort();
    this.closeContext(context);
    if (wasCasting && this.latest === context) {
      this.onError?.(error);
    }
  }

  private deliver(context: SessionContext, message: ServerMessage): void {
    if (context.closed) {
      return;
    }
    const previousState = context.session.state;
    context.session.onMessage(message);
    if (context.session.state !== "done") {
      return;
    }
    this.closeContext(context);
    if (this.latest === context && previousState === "casting") {
      const text = message.type === "replaced"
        ? "replaced"
        : message.type === "error"
          ? message.message || message.code
          : "cast ended";
      const error = new Error(text);
      if (message.type === "error") {
        Object.assign(error, {
          code: message.code,
          ...(message.profile ? { profile: message.profile } : {}),
        });
      }
      this.onError?.(error);
    }
  }
}

export function createBrowserCast(options: BrowserCastOptions): BrowserCast {
  return new BrowserCastController(options);
}

function narrowServerMessage(frame: unknown): ServerMessage | null {
  if (!frame || typeof frame !== "object" || typeof (frame as { type?: unknown }).type !== "string") {
    return null;
  }
  const type = (frame as { type: string }).type;
  if (type !== "error" && type !== "answer" && type !== "active" && type !== "finished" && type !== "replaced") {
    return null;
  }
  try {
    return parseMessageValue(frame);
  } catch {
    return null;
  }
}

function messageKey(message: ServerMessage): string | null {
  if ("sessionId" in message && "offerId" in message && typeof message.sessionId === "string" && typeof message.offerId === "string") {
    return `${message.sessionId}/${message.offerId}`;
  }
  return null;
}

function sessionKey(session: CastSession): string {
  return `${session.sessionId}/${session.offerId}`;
}
