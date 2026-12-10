import { CACHED_MESSAGE_LIMIT, CONNECT_TIMEOUT_MS, EOS_WAIT_MS, FINISH_TIMEOUT_MS, PCM_FORMAT } from "./constants.ts";
import type {
  ActiveMessage,
  AnswerMessage,
  CodecName,
  FinishedMessage,
  ServerMessage,
  SessionId,
} from "./messages.ts";
import { validateAnswerSdp, validateOfferSdp } from "./sdp-profile.ts";
import { SignalError } from "./errors.ts";
import type { LatencyProfileName } from "./latency-profile.ts";

export type CastState = "idle" | "connecting" | "casting" | "finishing" | "done";

export interface CastPeer {
  gatherOffer(): Promise<string>;
  setAnswer(sdp: string): Promise<void>;
  waitConnected(timeoutMs: number): Promise<void>;
  stopSending(): void;
  close(): void;
}

export interface CastSender {
  readonly open: boolean;
  send(message: ServerMessage): void;
}

export interface CastTimers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(id: unknown): void;
}

export interface FinishOptions {
  readonly hold?: boolean;
  readonly seq?: number;
  readonly timestamp?: number;
  readonly finalize?: () => void | Promise<void>;
}

interface Waiter {
  test(message: ServerMessage): boolean;
  resolve(message: ServerMessage): void;
  reject(err: Error): void;
  timer: unknown;
}

export interface CastSessionOptions {
  peer: CastPeer;
  sender: CastSender;
  timers?: CastTimers;
  volume?: number;
  codec?: CodecName;
  opusProfile?: LatencyProfileName;
  ids?: SessionId;
}

export class CastSession {
  private readonly peer: CastPeer;
  private readonly sender: CastSender;
  private readonly volume: number | undefined;
  private readonly codecName: CodecName;
  private readonly opusProfile: LatencyProfileName | undefined;
  private readonly ids: SessionId;
  private readonly timers: CastTimers;
  private sessionState: CastState = "idle";
  private wasReplaced = false;
  private generation = 0;
  private readonly waiters: Waiter[] = [];
  private readonly cached: ServerMessage[] = [];

  constructor(options: CastSessionOptions) {
    this.peer = options.peer;
    this.sender = options.sender;
    this.volume = options.volume;
    this.codecName = options.codec ?? "opus";
    this.opusProfile = options.opusProfile ?? (this.codecName === "opus" ? "20-280" : undefined);
    this.ids = options.ids ?? { sessionId: uuid(), offerId: uuid() };
    this.timers = options.timers ?? {
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
    };
  }

  get state(): CastState {
    return this.sessionState;
  }

  get replaced(): boolean {
    return this.wasReplaced;
  }

  get sessionId(): string {
    return this.ids.sessionId;
  }

  get offerId(): string {
    return this.ids.offerId;
  }

  get codec(): CodecName {
    return this.codecName;
  }

  onMessage(message: ServerMessage): void {
    if (this.sessionState === "done" || ("v" in message && message.v !== 1)) {
      return;
    }
    if (message.type === "error") {
      if (!message.fatal || (message.sessionId && (message.sessionId !== this.ids.sessionId || message.offerId !== this.ids.offerId))) {
        return;
      }
      this.cut(Object.assign(new Error(message.message || message.code), {
        code: message.code,
        ...(message.profile ? { profile: message.profile } : {}),
      }));
      return;
    }
    if (message.type === "replaced") {
      if (!matches(message, this.ids)) {
        return;
      }
      this.wasReplaced = true;
      this.cut(new Error("replaced"));
      return;
    }
    if (!isSessionMessage(message) || !matches(message, this.ids)) {
      return;
    }
    const index = this.waiters.findIndex((waiter) => waiter.test(message));
    if (index >= 0) {
      const [waiter] = this.waiters.splice(index, 1);
      this.timers.clearTimeout(waiter?.timer);
      waiter?.resolve(message);
      return;
    }
    if (message.type === "answer" || message.type === "active" || message.type === "finished") {
      this.cached.push(message);
      if (this.cached.length > CACHED_MESSAGE_LIMIT) {
        this.cached.shift();
      }
    }
  }

  async start(): Promise<void> {
    if (this.sessionState !== "idle") {
      throw new Error("already started");
    }
    this.sessionState = "connecting";
    const gen = ++this.generation;
    try {
      if (this.volume !== undefined) {
        this.sender.send({ v: 1, type: "volume", level: this.volume, seq: 1 });
      }
      const sdp = await this.peer.gatherOffer();
      this.ensure(gen);
      const offerProfile = this.codecName === "opus"
        ? validateOfferSdp("opus", sdp, this.opusProfile!)
        : validateOfferSdp("flac", sdp);
      const answerPromise = this.waitFor<AnswerMessage>(
        (message): message is AnswerMessage => message.type === "answer" && matches(message, this.ids),
        CONNECT_TIMEOUT_MS,
        "answer timeout",
      );
      void answerPromise.catch(() => undefined);
      this.sender.send({
        v: 1,
        type: "offer",
        ...this.ids,
        codec: this.codecName,
        format: PCM_FORMAT,
        ...(this.codecName === "opus" ? { opus: { profile: this.opusProfile! } } : {}),
        sdp,
      });
      const answer = await answerPromise;
      this.ensure(gen);
      if (answer.codec !== this.codecName) {
        throw new SignalError("invalid_answer", "answer codec does not match offer");
      }
      if (this.codecName === "opus" && answer.opus?.profile !== this.opusProfile) {
        throw new SignalError("invalid_answer", "answer Opus profile does not match offer");
      }
      validateAnswerSdp(this.codecName, offerProfile, answer.sdp);
      await this.peer.setAnswer(answer.sdp);
      this.ensure(gen);
      const activePromise = this.waitFor<ActiveMessage>(
        (message): message is ActiveMessage => message.type === "active" && matches(message, this.ids),
        CONNECT_TIMEOUT_MS,
        "active timeout",
      );
      void activePromise.catch(() => undefined);
      await Promise.all([
        this.peer.waitConnected(CONNECT_TIMEOUT_MS),
        activePromise,
      ]);
      this.ensure(gen);
      this.sessionState = "casting";
    } catch (err) {
      this.cut(err instanceof Error ? err : new Error(String(err)));
      throw err;
    }
  }

  async finish(finishOptions: FinishOptions = {}): Promise<void> {
    if (this.sessionState !== "casting") {
      const err = new Error("not casting");
      this.cut(err);
      throw err;
    }
    this.sessionState = "finishing";
    const gen = ++this.generation;
    const timeout = this.deadline(FINISH_TIMEOUT_MS);
    try {
      const work = (async () => {
        if (this.codecName === "opus") {
          this.peer.stopSending();
          if (finishOptions.hold) {
            await this.delay(EOS_WAIT_MS);
            this.ensure(gen);
          }
        }
        const completed = this.waitFor<FinishedMessage>(
          (message): message is FinishedMessage => message.type === "finished" && matches(message, this.ids),
          0,
          "finished timeout",
        );
        void completed.catch(() => undefined);
        if (finishOptions.finalize) {
          await finishOptions.finalize();
          this.ensure(gen);
        }
        if (this.codecName === "opus") {
          const hasLast = finishOptions.seq !== undefined && finishOptions.timestamp !== undefined;
          this.sender.send({
            v: 1,
            type: "eos",
            ...this.ids,
            ...(hasLast ? { lastSeq: finishOptions.seq, lastTimestamp: finishOptions.timestamp } : {}),
          });
        } else if (!finishOptions.finalize) {
          throw new Error("missing FLAC finalizer");
        }
        await completed;
        this.ensure(gen);
      })();
      void work.catch(() => undefined);
      await Promise.race([work, timeout.promise]);
      this.sessionState = "done";
      this.peer.close();
    } catch (err) {
      this.cut(err instanceof Error ? err : new Error(String(err)));
      throw err;
    } finally {
      timeout.cancel();
    }
  }

  abort(): void {
    this.cut(new Error("aborted"));
  }

  onSenderClose(): void {
    this.cut(new Error("signaling closed"));
  }

  private cut(err: Error): void {
    if (this.sessionState === "done") {
      return;
    }
    this.sessionState = "done";
    this.generation += 1;
    for (const waiter of this.waiters.splice(0)) {
      this.timers.clearTimeout(waiter.timer);
      waiter.reject(err);
    }
    this.peer.close();
  }

  private ensure(gen: number): void {
    if (this.sessionState === "done" || this.generation !== gen) {
      throw new Error("cast ended");
    }
  }

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => this.timers.setTimeout(resolve, ms));
  }

  private deadline(ms: number): { promise: Promise<never>; cancel: () => void } {
    let timer: unknown;
    const promise = new Promise<never>((_, reject) => {
      timer = this.timers.setTimeout(() => {
        const err = new Error("finished timeout");
        this.cut(err);
        reject(err);
      }, ms);
    });
    return {
      promise,
      cancel: () => this.timers.clearTimeout(timer),
    };
  }

  private waitFor<T extends ServerMessage>(test: (message: ServerMessage) => message is T, timeoutMs: number, timeoutText: string): Promise<T> {
    const cachedIndex = this.cached.findIndex(test);
    if (cachedIndex >= 0) {
      return Promise.resolve(this.cached.splice(cachedIndex, 1)[0] as T);
    }
    return new Promise<T>((resolve, reject) => {
      const waiter: Waiter = {
        test,
        resolve: resolve as (message: ServerMessage) => void,
        reject,
        timer: undefined,
      };
      if (timeoutMs > 0) {
        waiter.timer = this.timers.setTimeout(() => {
          const index = this.waiters.indexOf(waiter);
          if (index >= 0) {
            this.waiters.splice(index, 1);
          }
          reject(new Error(timeoutText));
        }, timeoutMs);
      }
      this.waiters.push(waiter);
    });
  }
}

export function createCastSession(options: CastSessionOptions): CastSession {
  return new CastSession(options);
}

function isSessionMessage(message: ServerMessage): message is AnswerMessage | ActiveMessage | FinishedMessage {
  return message.type === "answer" || message.type === "active" || message.type === "finished";
}

function matches(message: SessionId, ids: SessionId): boolean {
  return message.sessionId === ids.sessionId && message.offerId === ids.offerId;
}

function uuid(): string {
  const cryptoObject = globalThis.crypto;
  if (cryptoObject?.randomUUID) {
    return cryptoObject.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (cryptoObject?.getRandomValues) {
    cryptoObject.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = [...bytes].map((value) => value.toString(16).padStart(2, "0"));
  return `${hex.slice(0, 4).join("")}-${hex.slice(4, 6).join("")}-${hex.slice(6, 8).join("")}-${hex.slice(8, 10).join("")}-${hex.slice(10).join("")}`;
}
