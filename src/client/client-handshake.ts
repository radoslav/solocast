import { CONNECT_TIMEOUT_MS, MAX_MESSAGE_BYTES } from "../shared/constants.ts";
import { clientCapabilities } from "../shared/capabilities.ts";
import { withTimeout } from "../shared/async.ts";
import type { CodecName, ReadyMessage, ServerMessage, VolumeUpdate } from "../shared/messages.ts";
import { writeMessage, type SignalWriter } from "../shared/protocol.ts";

export type HandshakeMessageResult = "handled" | "unhandled";

export class ClientHandshake {
  private readonly codec: CodecName;
  private readonly nack: boolean;
  private readyResolve: ((message: ReadyMessage) => void) | undefined;
  private readyReject: ((error: Error) => void) | undefined;
  private isReady = false;
  private failureReason: string | undefined;
  private lastReceivedVolume: VolumeUpdate | undefined;

  constructor(codec: CodecName, nack = true) {
    this.codec = codec;
    this.nack = nack;
  }

  get ready(): boolean {
    return this.isReady;
  }

  get failure(): string | undefined {
    return this.failureReason;
  }

  get lastVolume(): VolumeUpdate | undefined {
    return this.lastReceivedVolume;
  }

  async start(socket: SignalWriter, authToken?: string): Promise<ReadyMessage> {
    const readyPromise = new Promise<ReadyMessage>((resolve, reject) => {
      this.readyResolve = resolve;
      this.readyReject = reject;
    });
    writeMessage(socket, {
      v: 1,
      type: "hello",
      capabilities: clientCapabilities(this.codec, this.nack),
      ...(authToken ? { token: authToken } : {}),
    });
    const ready = await withTimeout(readyPromise, CONNECT_TIMEOUT_MS, "ready timeout", "ready_timeout");
    if (ready.maxMessageBytes !== MAX_MESSAGE_BYTES) {
      throw new Error("unsupported message limit");
    }
    if (!ready.capabilities.codecs.includes(this.codec)) {
      throw new Error(`codec not accepted: ${this.codec}`);
    }
    return ready;
  }

  onMessage(message: ServerMessage): HandshakeMessageResult {
    if (message.type === "ready") {
      if (this.isReady) {
        this.failureReason ??= "duplicate ready";
        this.readyReject?.(new Error("duplicate ready"));
        return "handled";
      }
      this.isReady = true;
      this.readyResolve?.(message);
      return "handled";
    }
    if (!this.isReady) {
      if (message.type === "error") {
        this.failureReason ??= message.message || message.code;
        this.readyReject?.(new Error(this.failureReason));
      } else {
        this.failureReason ??= "message before ready";
        this.readyReject?.(new Error(this.failureReason));
      }
      return "handled";
    }
    if (message.type === "volume" && message.revision !== undefined) {
      this.lastReceivedVolume = message;
    }
    return "unhandled";
  }

  reject(error: Error): void {
    this.readyReject?.(error);
  }

  dispose(): void {
    this.readyResolve = undefined;
    this.readyReject = undefined;
  }
}
