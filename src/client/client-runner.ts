import { messageOf } from "../shared/cli.ts";
import { SignalError } from "../shared/errors.ts";
import { CONNECT_TIMEOUT_MS } from "../shared/constants.ts";
import { createCastSession, type CastSession } from "../shared/cast-session.ts";
import type { ServerMessage } from "../shared/messages.ts";
import { endSignal, LineBuffer, writeMessage, type SignalWriter } from "../shared/protocol.ts";
import { parseServerMessage } from "../shared/message-parser.ts";
import { connectTcp } from "../shared/tcp.ts";
import { createOpusClientMedia } from "./opus-media.ts";
import { createFlacClientMedia } from "./flac-media.ts";
import { ClientHandshake } from "./client-handshake.ts";
import { runPcmSendLoop } from "./pcm-pacer.ts";
import type { ClientExit, RunClientOptions } from "./client-types.ts";
import type { ClientMedia } from "./media.ts";
import type { PcmSource } from "./wav.ts";
import { LATENCY_PROFILES } from "../shared/latency-profile.ts";

export class ClientRunner {
  private readonly options: RunClientOptions;
  private readonly source: PcmSource;
  private readonly codec: NonNullable<RunClientOptions["codec"]>;
  private readonly handshake: ClientHandshake;
  private media: ClientMedia | undefined;
  private socket: SignalWriter | undefined;
  private session: CastSession | undefined;
  private detachVolume = () => {};
  private socketEnded = false;
  private remoteClosed = false;
  private stopped = false;
  private failure: string | undefined;
  private readonly protocolWarnings = new Set<string>();
  private framesSent = 0;
  private abortReject: ((error: Error) => void) | undefined;

  constructor(options: RunClientOptions) {
    this.options = options;
    this.source = options.source;
    this.codec = options.codec ?? "opus";
    this.handshake = new ClientHandshake(this.codec, this.options.nack);
  }

  async run(): Promise<ClientExit> {
    const signal = this.options.signal;
    let rejectAbort!: (error: Error) => void;
    const aborted = new Promise<never>((_, reject) => {
      rejectAbort = reject;
    });
    void aborted.catch(() => undefined);
    this.abortReject = rejectAbort;
    const onAbort = () => {
      this.stopped = true;
      this.source.stop();
      this.handshake.reject(abortError());
      this.abortReject?.(abortError());
      this.session?.abort();
      this.endSocket();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    let pendingMedia: Promise<ClientMedia> | undefined;
    try {
      if (signal?.aborted) {
        return { code: 0, reason: "quit", framesSent: 0 };
      }
      const lines = new LineBuffer();
      this.socket = await connectTcp(this.options.host, this.options.port, {
        data: (_sock, data) => {
          try {
            for (const line of lines.push(data)) {
              this.noteLine(line);
            }
          } catch (err) {
            this.failure = this.failure ?? messageOf(err, "client failed");
            this.source.stop();
            this.handshake.reject(err instanceof Error ? err : new Error(String(err)));
            this.session?.abort();
          }
        },
        close: () => {
          this.remoteClosed = true;
          try {
            for (const line of lines.finish()) {
              this.noteLine(line);
            }
          } catch (err) {
            this.failure = this.failure ?? messageOf(err, "client failed");
          }
          this.source.stop();
          this.handshake.reject(new Error("signaling closed"));
          this.session?.onSenderClose();
        },
        error: (_sock, err) => {
          this.failure = this.failure ?? messageOf(err, "client failed");
          this.remoteClosed = true;
          this.source.stop();
          this.handshake.reject(err);
          this.session?.onSenderClose();
        },
      }, { timeoutMs: CONNECT_TIMEOUT_MS, signal });
      if (this.stopped) {
        throw abortError();
      }
      const live = this.socket;
      const ready = await this.handshake.start(live, this.options.authToken);
      const opusProfile = this.codec === "opus" ? ready.capabilities.opus?.profile : undefined;
      if (this.codec === "opus" && !opusProfile) {
        throw new Error("missing Opus profile in ready");
      }
      if (opusProfile) {
        this.source.setFrameSize?.(LATENCY_PROFILES[opusProfile].frameMs);
      }
      const runner = this;
      this.detachVolume = this.options.onSocket?.((message) => {
        if (!this.socketEnded && !this.remoteClosed && this.handshake.ready) {
          writeMessage(live, message);
        }
      }) ?? (() => {});
      const lastVolume = this.handshake.lastVolume;
      if (this.options.onVolume && lastVolume !== undefined) {
        this.options.onVolume(lastVolume);
      }
      if (this.stopped) {
        throw abortError();
      }
      pendingMedia = this.codec === "flac"
        ? createFlacClientMedia(this.source, this.options.onPeerCreated)
        : createOpusClientMedia(this.source, this.options.onPeerCreated, this.options.nack, this.options.latencyTelemetry, LATENCY_PROFILES[opusProfile!]);
      const media = await Promise.race([pendingMedia, aborted]);
      this.media = media;
      if (this.stopped) {
        throw abortError();
      }
      const session = createCastSession({
        peer: media.peer,
        sender: {
          get open() {
            return !runner.socketEnded && !runner.remoteClosed && runner.handshake.ready;
          },
          send: (message) => writeMessage(live, message),
        },
        codec: this.codec,
        opusProfile,
        volume: this.options.volume,
      });
      this.session = session;

      await session.start();
      await runPcmSendLoop({
        source: this.source,
        media,
        isActive: () => !this.stopped && !this.remoteClosed && session.state === "casting",
        onFrame: () => {
          this.framesSent += 1;
        },
        telemetry: this.options.latencyTelemetry,
      });
      if (session.state === "casting") {
        const last = media.lastRtp();
        await session.finish({
          hold: this.framesSent > 0,
          seq: last?.seq,
          timestamp: last?.timestamp,
          finalize: media.finalize,
        });
        return { code: 0, reason: "eos", framesSent: this.framesSent };
      }
      if (this.stopped) {
        return { code: 0, reason: "quit", framesSent: this.framesSent };
      }
      if (session.replaced) {
        return { code: 2, reason: "replaced", framesSent: this.framesSent };
      }
      return { code: 1, reason: this.failure ?? "connection closed", framesSent: this.framesSent };
    } catch (err) {
      if (this.stopped || signal?.aborted) {
        return { code: 0, reason: "quit", framesSent: this.framesSent };
      }
      if (this.session?.replaced) {
        return { code: 2, reason: "replaced", framesSent: this.framesSent };
      }
      return { code: 1, reason: this.failure ?? messageOf(err, "client failed"), framesSent: this.framesSent };
    } finally {
      signal?.removeEventListener("abort", onAbort);
      this.abortReject = undefined;
      this.handshake.dispose();
      this.source.stop();
      this.detachVolume();
      if (pendingMedia) {
        void pendingMedia.then((media) => {
          if (this.media !== media) {
            return media.close();
          }
          return undefined;
        }).catch(() => undefined);
      }
      if (this.media) {
        await this.media.close().catch(() => undefined);
      }
      this.endSocket();
    }
  }

  private noteLine(line: string): void {
    try {
      const message = parseServerMessage(line);
      if (message) {
        this.note(message);
      }
    } catch (err) {
      if (!(err instanceof SignalError) || err.fatal) {
        throw err;
      }
      if (!this.protocolWarnings.has(err.code)) {
        this.protocolWarnings.add(err.code);
        console.error(err.message || err.code);
      }
    }
  }

  private note(message: ServerMessage): void {
    if (this.handshake.onMessage(message) === "handled") {
      this.failure = this.failure ?? this.handshake.failure;
      if (!this.handshake.ready) {
        this.source.stop();
      }
      return;
    }
    if (message.type === "volume" && message.revision !== undefined) {
      if (!this.options.onVolume) {
        console.error(`volume ${message.level}`);
      }
      this.options.onVolume?.(message);
    }
    const session = this.session;
    const wasDone = session?.state === "done";
    session?.onMessage(message);
    const stateAfter = session?.state;
    if (session && !wasDone && stateAfter === "done" && message.type === "error" && message.fatal) {
      this.failure = this.failure ?? (message.message || message.code);
    }
    if (session?.state === "done") {
      this.source.stop();
    }
  }

  private endSocket(): void {
    if (this.socket && !this.socketEnded) {
      this.socketEnded = true;
      endSignal(this.socket);
    }
  }
}

function abortError(): Error {
  return Object.assign(new Error("aborted"), { name: "AbortError", code: "aborted" });
}
