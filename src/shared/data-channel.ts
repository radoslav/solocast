import {
  FLAC_HIGH_WATERMARK_BYTES,
  FLAC_LIVE_CONGESTION_MS,
  FLAC_LOW_WATERMARK_BYTES,
  FINISH_TIMEOUT_MS,
} from "./constants.ts";
import { encodeFlacFrame, type FlacFrame } from "./flac-channel.ts";

export interface DataChannelLike {
  readonly readyState: string;
  bufferedAmount: number;
  bufferedAmountLowThreshold: number;
  send(data: any): void;
  close(): void;
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

export function waitDataChannelOpen(channel: DataChannelLike, timeoutMs: number): Promise<void> {
  if (channel.readyState === "open") {
    return Promise.resolve();
  }
  if (channel.readyState === "closed" || channel.readyState === "closing") {
    return Promise.reject(new Error(`DataChannel ${channel.readyState}`));
  }
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      channel.removeEventListener("open", onOpen);
      channel.removeEventListener("error", onError);
      channel.removeEventListener("close", onClose);
    };
    const onOpen = () => {
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      reject(new Error("DataChannel error"));
    };
    const onClose = () => {
      cleanup();
      reject(new Error("DataChannel closed"));
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("DataChannel open timeout"));
    }, timeoutMs);
    channel.addEventListener("open", onOpen);
    channel.addEventListener("error", onError);
    channel.addEventListener("close", onClose);
    if (channel.readyState === "open") {
      onOpen();
    }
  });
}

export interface FlacDataChannelWriterOptions {
  channel: DataChannelLike;
  mapData?: (bytes: Uint8Array) => unknown;
  highWatermark?: number;
  lowWatermark?: number;
  congestionMs?: number;
}

export class FlacDataChannelWriter {
  private readonly channel: DataChannelLike;
  private readonly high: number;
  private readonly low: number;
  private readonly congestionMs: number;
  private readonly mapData: (bytes: Uint8Array) => unknown;
  private chain = Promise.resolve();
  private aborted = false;
  private endWasSent = false;
  private readonly abortWaiters = new Set<() => void>();

  constructor(options: FlacDataChannelWriterOptions) {
    this.channel = options.channel;
    this.high = options.highWatermark ?? FLAC_HIGH_WATERMARK_BYTES;
    this.low = options.lowWatermark ?? FLAC_LOW_WATERMARK_BYTES;
    this.congestionMs = options.congestionMs ?? FLAC_LIVE_CONGESTION_MS;
    this.mapData = options.mapData ?? ((bytes: Uint8Array) => bytes);
    this.channel.bufferedAmountLowThreshold = this.low;
  }

  get endSent(): boolean {
    return this.endWasSent;
  }

  send(frame: FlacFrame): Promise<void> {
    const bytes = encodeFlacFrame(frame);
    this.chain = this.chain.then(async () => {
      if (this.aborted) {
        throw new Error("DataChannel writer aborted");
      }
      if (this.channel.readyState !== "open") {
        throw new Error(`DataChannel ${this.channel.readyState}`);
      }
      if (this.channel.bufferedAmount > this.high) {
        await this.waitForAmount(this.low, this.congestionMs);
      }
      this.channel.send(this.mapData(bytes));
      if (frame.type === "end") {
        this.endWasSent = true;
      }
    });
    return this.chain;
  }

  async finish(endSampleIndex: bigint): Promise<void> {
    await this.send({ type: "end", sampleIndex: endSampleIndex, sampleCount: 0, payload: new Uint8Array() });
    await this.waitForAmount(0, FINISH_TIMEOUT_MS, true);
  }

  abort(): void {
    if (this.aborted) {
      return;
    }
    this.aborted = true;
    for (const reject of this.abortWaiters) {
      reject();
    }
    this.abortWaiters.clear();
  }

  private waitForAmount(target: number, timeoutMs: number, allowCloseAfterEnd = false): Promise<void> {
    if (this.aborted) {
      return Promise.reject(new Error("DataChannel writer aborted"));
    }
    if (this.channel.readyState === "closed" || this.channel.readyState === "closing") {
      if (allowCloseAfterEnd && this.endWasSent) {
        return Promise.resolve();
      }
      return Promise.reject(new Error(`DataChannel ${this.channel.readyState}`));
    }
    if (this.channel.bufferedAmount <= target) {
      return Promise.resolve();
    }
    this.channel.bufferedAmountLowThreshold = target;
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        this.abortWaiters.delete(onAbort);
        this.channel.removeEventListener("bufferedamountlow", onChange);
        this.channel.removeEventListener("close", onClose);
        this.channel.removeEventListener("error", onError);
        this.channel.bufferedAmountLowThreshold = this.low;
      };
      const onChange = () => {
        if (this.channel.readyState === "closed" || this.channel.readyState === "closing") {
          onClose();
        } else if (this.channel.bufferedAmount <= target) {
          cleanup();
          resolve();
        }
      };
      const onClose = () => {
        cleanup();
        if (allowCloseAfterEnd && this.endWasSent && !this.aborted) {
          resolve();
        } else {
          reject(new Error(`DataChannel ${this.channel.readyState}`));
        }
      };
      const onError = () => {
        cleanup();
        reject(new Error("DataChannel error"));
      };
      const onAbort = () => {
        cleanup();
        reject(new Error("DataChannel writer aborted"));
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(target === 0 ? "DataChannel drain timeout" : "DataChannel congestion"));
      }, timeoutMs);
      this.channel.addEventListener("bufferedamountlow", onChange);
      this.channel.addEventListener("close", onClose);
      this.channel.addEventListener("error", onError);
      this.abortWaiters.add(onAbort);
      onChange();
    });
  }
}

export function createFlacDataChannelWriter(options: FlacDataChannelWriterOptions): FlacDataChannelWriter {
  return new FlacDataChannelWriter(options);
}
