import { BYTES_PER_SAMPLE_FRAME } from "../../shared/constants.ts";
import { asError } from "../../shared/guards.ts";

export type PendingPcm = {
  pcm: Uint8Array;
  sampleCount: number;
};

export interface FlacEncodePumpOptions {
  readonly maxPendingBytes: number;
  readonly encode: (pcm: ArrayBuffer) => Promise<void>;
  readonly onError: (error: Error) => void;
}

export class FlacEncodePump {
  private readonly options: FlacEncodePumpOptions;
  private readonly pending: PendingPcm[] = [];
  private pendingBytes = 0;
  private pumpPromise: Promise<void> | undefined;
  private closed = false;
  private failure: Error | undefined;

  constructor(options: FlacEncodePumpOptions) {
    this.options = options;
  }

  push(block: PendingPcm): void {
    if (this.closed) {
      return;
    }
    const byteLength = block.pcm.byteLength;
    if (this.pendingBytes + byteLength > this.options.maxPendingBytes) {
      throw new Error(`FLAC PCM queue congestion (limit ${this.options.maxPendingBytes} bytes)`);
    }
    this.pending.push(block);
    this.pendingBytes += byteLength;
    this.ensurePump();
  }

  async drain(): Promise<void> {
    while (this.pending.length > 0 || this.pumpPromise) {
      if (!this.pumpPromise) {
        this.ensurePump();
      }
      const running = this.pumpPromise;
      if (running) {
        await running;
      }
    }
  }

  close(error: Error): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.failure = error;
    this.pending.length = 0;
    this.pendingBytes = 0;
  }

  private ensurePump(): void {
    if (this.pumpPromise || this.closed) {
      return;
    }
    const running = this.pump();
    this.pumpPromise = running;
    void running.then(
      () => this.settlePump(running),
      (cause: unknown) => {
        this.settlePump(running);
        this.options.onError(asError(cause));
      },
    );
  }

  private async pump(): Promise<void> {
    while (this.pending.length > 0) {
      if (this.closed) {
        throw this.failure ?? new Error("FLAC capture aborted");
      }
      const block = this.pending.shift();
      if (!block) {
        return;
      }
      await this.options.encode(block.pcm.buffer as ArrayBuffer);
      this.pendingBytes -= block.sampleCount * BYTES_PER_SAMPLE_FRAME;
    }
  }

  private settlePump(running: Promise<void>): void {
    if (this.pumpPromise === running) {
      this.pumpPromise = undefined;
    }
    if (!this.closed && this.pending.length > 0) {
      this.ensurePump();
    }
  }
}
