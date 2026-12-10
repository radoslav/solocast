/// <reference lib="dom" />
import { CONNECT_TIMEOUT_MS, MAX_MESSAGE_BYTES, type OpusFrameSize } from "../../shared/constants.ts";
import { SignalError } from "../../shared/errors.ts";
import { isLatencyProfileName, type LatencyProfileName } from "../../shared/latency-profile.ts";
import { parseMessageValue, parseServerMessageValue, serializeMessage } from "../../shared/message-parser.ts";
import type { ServerMessage } from "../../shared/messages.ts";

export const BROWSER_OPUS_FRAME_SIZES: readonly OpusFrameSize[] = [20, 10];

export interface BrowserSignalingTimers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(id: unknown): void;
}

export interface BrowserSignalingOptions {
  readonly url: string;
  readonly authToken?: string;
  readonly timers?: BrowserSignalingTimers;
  readonly onConnecting: () => void;
  readonly onReady: () => void;
  readonly onClose: (error?: Error) => void;
  readonly onFrame: (message: ServerMessage) => void;
}

export class BrowserSignalingConnection {
  private readonly options: BrowserSignalingOptions;
  private readonly timers: BrowserSignalingTimers;
  private socket: WebSocket | null = null;
  private opening: Promise<WebSocket> | null = null;
  private socketReady = false;
  private codecs: string[] = [];
  private profile: LatencyProfileName | undefined;
  private readonly warnings = new Set<string>();

  constructor(options: BrowserSignalingOptions) {
    this.options = options;
    this.timers = options.timers ?? {
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
    };
  }

  get acceptedCodecs(): readonly string[] {
    return [...this.codecs];
  }

  get opusProfile(): LatencyProfileName | undefined {
    return this.profile;
  }

  get isOpen(): boolean {
    return this.socket?.readyState === WebSocket.OPEN;
  }

  open(): Promise<WebSocket> {
    if (this.socket && this.socket.readyState === WebSocket.OPEN && this.socketReady) {
      return Promise.resolve(this.socket);
    }
    if (this.socket && (this.socket.readyState === WebSocket.CONNECTING || this.socket.readyState === WebSocket.OPEN) && this.opening) {
      return this.opening;
    }
    this.options.onConnecting();
    const next = new WebSocket(this.options.url);
    this.socket = next;
    this.socketReady = false;
    this.codecs = [];
    this.profile = undefined;

    let settled = false;
    let terminated = false;
    let closeNotified = false;
    let timer: unknown;
    let resolvePending!: (socket: WebSocket) => void;
    let rejectPending!: (error: Error) => void;
    const pending = new Promise<WebSocket>((resolve, reject) => {
      resolvePending = resolve;
      rejectPending = reject;
    });
    this.opening = pending;

    const cleanup = () => {
      if (timer !== undefined) {
        this.timers.clearTimeout(timer);
        timer = undefined;
      }
      next.removeEventListener("open", onOpen);
      next.removeEventListener("message", onMessage);
      next.removeEventListener("close", onClose);
    };
    const notifyClose = (error?: Error) => {
      if (closeNotified) {
        return;
      }
      closeNotified = true;
      if (this.socket === next) {
        this.socket = null;
        this.socketReady = false;
        this.options.onClose(error);
      }
    };
    const fail = (error: Error, closeSocket: boolean) => {
      if (settled) {
        return;
      }
      settled = true;
      terminated = true;
      cleanup();
      if (this.opening === pending) {
        this.opening = null;
      }
      rejectPending(error);
      if (closeSocket) {
        next.close();
      }
      notifyClose(error);
    };
    const succeed = () => {
      if (settled || terminated || this.socket !== next) {
        return;
      }
      settled = true;
      if (timer !== undefined) {
        this.timers.clearTimeout(timer);
        timer = undefined;
      }
      if (this.opening === pending) {
        this.opening = null;
      }
      next.removeEventListener("open", onOpen);
      try {
        this.options.onReady();
      } finally {
        resolvePending(next);
      }
    };
    const onOpen = () => {
      if (settled || terminated || this.socket !== next) {
        return;
      }
      try {
        next.send(serializeMessage({
          v: 1,
          type: "hello",
          capabilities: {
            codecs: ["opus", "flac"],
            opus: { frameSizes: [...BROWSER_OPUS_FRAME_SIZES], features: ["nack", "fec"] },
          },
          ...(this.options.authToken ? { token: this.options.authToken } : {}),
        }));
      } catch (error) {
        fail(error instanceof Error ? error : new Error(String(error)), true);
      }
    };
    const onMessage = (event: MessageEvent) => {
      if (terminated || this.socket !== next) {
        return;
      }
      let frame: unknown;
      try {
        frame = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (!frame || typeof frame !== "object" || typeof (frame as { type?: unknown }).type !== "string") {
        return;
      }
      const message = frame as { type: string; message?: unknown; code?: unknown; profile?: unknown };
      if (!this.socketReady) {
        if (message.type === "ready") {
          try {
            const ready = parseMessageValue(frame);
            if (ready.type !== "ready" || ready.maxMessageBytes !== MAX_MESSAGE_BYTES) {
              throw new Error("invalid ready");
            }
            this.codecs = [...ready.capabilities.codecs];
            this.profile = ready.capabilities.opus?.profile;
            this.socketReady = true;
          } catch (error) {
            fail(error instanceof Error ? error : new Error(String(error)), true);
            return;
          }
          succeed();
        } else if (message.type === "error") {
          const error = Object.assign(new Error(String(message.message || message.code || "error")), {
            ...(typeof message.code === "string" ? { code: message.code } : {}),
            ...(isLatencyProfileName(message.profile) ? { profile: message.profile } : {}),
          });
          fail(error, true);
        }
        return;
      }
      if (message.type === "ready") {
        return;
      }
      this.parseFrame(frame);
    };
    const onClose = () => {
      if (terminated) {
        return;
      }
      terminated = true;
      const shouldReject = !settled;
      settled = true;
      cleanup();
      if (this.opening === pending) {
        this.opening = null;
      }
      if (shouldReject) {
        rejectPending(new Error("socket closed"));
      }
      notifyClose();
    };

    next.addEventListener("open", onOpen);
    next.addEventListener("message", onMessage);
    next.addEventListener("close", onClose);
    timer = this.timers.setTimeout(() => fail(new Error("connect timeout"), true), CONNECT_TIMEOUT_MS);
    return pending;
  }

  /**
   * §2 boundary policy: parse once here and hand typed messages downstream.
   * The browser ignores malformed frames it cannot correlate; log each code once.
   */
  private parseFrame(frame: unknown): void {
    let message: ServerMessage | undefined;
    try {
      message = parseServerMessageValue(frame);
    } catch (error) {
      this.warn(error);
      return;
    }
    if (message) {
      this.options.onFrame(message);
    }
  }

  private warn(error: unknown): void {
    const code = error instanceof SignalError ? error.code : "invalid_message";
    if (this.warnings.has(code)) {
      return;
    }
    this.warnings.add(code);
    console.error(error instanceof SignalError && error.message ? error.message : code);
  }

  sendVolume(level: number, seq: number): void {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN || !this.socketReady) {
      return;
    }
    const message = { v: 1, type: "volume", level, seq } as const;
    this.socket.send(serializeMessage(message));
  }
}
