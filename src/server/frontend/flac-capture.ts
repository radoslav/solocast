/// <reference lib="dom" />
import {
  BYTES_PER_SAMPLE_FRAME,
  FLAC_INIT_TIMEOUT_MS,
  PCM_BLOCK_SAMPLES,
  SAMPLE_RATE,
} from "../../shared/constants.ts";
import { withTimeout } from "../../shared/async.ts";
import {
  createFlacDataChannelWriter,
  type DataChannelLike,
  type FlacDataChannelWriter,
} from "../../shared/data-channel.ts";
import { asError, isRecord } from "../../shared/guards.ts";
import { stopTracks } from "./devices.ts";
import { FlacEncodePump } from "./flac-encode-pump.ts";
import { FlacWorkerClient, type FlacWorkerCommand } from "./flac-worker-client.ts";
import type { FlacWorkerResponse } from "./flac-worker.ts";

const OUTPUT_SAMPLE_RATE = SAMPLE_RATE;
const OUTPUT_BLOCK_SAMPLES = PCM_BLOCK_SAMPLES;
const DEFAULT_PENDING_PCM_BYTES = 1024 * 1024;

export interface BrowserFlacCapture {
  prepare(): Promise<void>;
  start(): Promise<void>;
  finish(): Promise<void>;
  abort(): void;
}

export interface FlacCaptureFactoryOptions {
  readonly stream: object;
  readonly channel: DataChannelLike;
  readonly onError: (error: Error) => void;
}

export type FlacCaptureFactory = (options: FlacCaptureFactoryOptions) => BrowserFlacCapture;

export interface FlacCaptureOptions extends FlacCaptureFactoryOptions {
  readonly contextFactory?: () => AudioContext;
  readonly workerFactory?: () => Worker;
  readonly workerUrl?: string;
  readonly workletUrl?: string;
  readonly initTimeoutMs?: number;
  readonly maxPendingPcmBytes?: number;
}

export class FlacCapture implements BrowserFlacCapture {
  private readonly options: FlacCaptureOptions;
  private readonly writer: FlacDataChannelWriter;
  private readonly pump: FlacEncodePump;
  private context: AudioContext | undefined;
  private source: MediaStreamAudioSourceNode | undefined;
  private node: AudioWorkletNode | undefined;
  private workerClient: FlacWorkerClient | undefined;
  private preparePromise: Promise<void> | undefined;
  private activationPromise: Promise<void> | undefined;
  private finishPromise: Promise<void> | undefined;
  private flushWaiter: { resolve: () => void; reject: (error: Error) => void } | undefined;
  private initialBlock: Extract<FlacWorkerResponse, { type: "init" }>["init"] | undefined;
  private workletActive = false;
  private closed = false;
  private finished = false;
  private failure: Error | undefined;

  private readonly onProcessorError = (): void => {
    this.fail(new Error("FLAC AudioWorklet processor error"));
  };

  private readonly onChannelError = (): void => {
    this.fail(new Error("FLAC DataChannel error"));
  };

  private readonly onChannelClose = (): void => {
    if (!this.finished && !this.writer.endSent) {
      this.fail(new Error("FLAC DataChannel closed"));
    }
  };

  private readonly onWorkletMessage = (event: MessageEvent): void => {
    if (!isRecord(event.data) || typeof event.data.type !== "string") {
      this.fail(new Error("Invalid FLAC AudioWorklet message"));
      return;
    }
    if (event.data.type === "flushed") {
      this.workletActive = false;
      const waiter = this.flushWaiter;
      this.flushWaiter = undefined;
      waiter?.resolve();
      return;
    }
    if (event.data.type !== "pcm" || !this.workletActive || this.closed) {
      return;
    }
    const sampleCount = event.data.sampleCount;
    if (
      !(event.data.pcm instanceof ArrayBuffer) ||
      !Number.isInteger(sampleCount) ||
      typeof sampleCount !== "number" ||
      sampleCount < 1 ||
      sampleCount > OUTPUT_BLOCK_SAMPLES ||
      event.data.pcm.byteLength !== sampleCount * BYTES_PER_SAMPLE_FRAME
    ) {
      this.fail(new Error("Invalid FLAC PCM block"));
      return;
    }
    try {
      this.pump.push({ pcm: new Uint8Array(event.data.pcm), sampleCount });
    } catch (cause) {
      this.fail(asError(cause));
    }
  };

  constructor(options: FlacCaptureOptions) {
    this.options = options;
    this.writer = createFlacDataChannelWriter({ channel: options.channel });
    const maxPendingPcmBytes = options.maxPendingPcmBytes ?? DEFAULT_PENDING_PCM_BYTES;
    if (!Number.isSafeInteger(maxPendingPcmBytes) || maxPendingPcmBytes < BYTES_PER_SAMPLE_FRAME) {
      throw new RangeError("maxPendingPcmBytes must be a positive safe integer");
    }
    this.pump = new FlacEncodePump({
      maxPendingBytes: maxPendingPcmBytes,
      encode: async (pcm) => {
        const response = await this.requestWorker({ type: "encode", pcm });
        if (response.type !== "encoded") {
          throw new Error(`Unexpected FLAC worker response: ${response.type}`);
        }
        for (const block of response.blocks) {
          await this.writer.send(block);
        }
      },
      onError: (error) => this.fail(error),
    });
  }

  prepare(): Promise<void> {
    if (this.closed) {
      return Promise.reject(this.failure ?? new Error("FLAC capture is closed"));
    }
    this.preparePromise ??= withTimeout(
      this.prepareResources(),
      this.options.initTimeoutMs ?? FLAC_INIT_TIMEOUT_MS,
      "FLAC initialization timeout",
      "flac_init_timeout",
    ).catch((cause: unknown) => {
      const error = asError(cause);
      this.abort();
      throw error;
    });
    return this.preparePromise;
  }

  start(): Promise<void> {
    this.activationPromise ??= (async () => {
      await this.prepare();
      await this.activateCapture();
    })().catch((cause: unknown) => {
      const error = asError(cause);
      this.abort();
      throw error;
    });
    return this.activationPromise;
  }

  finish(): Promise<void> {
    if (this.finished) {
      return Promise.resolve();
    }
    if (this.closed) {
      return Promise.reject(this.failure ?? new Error("FLAC capture is closed"));
    }
    this.finishPromise ??= this.finalize().catch((cause: unknown) => {
      const error = asError(cause);
      this.fail(error);
      throw error;
    });
    return this.finishPromise;
  }

  abort(): void {
    if (this.closed) {
      return;
    }
    this.close(this.failure ?? new Error("FLAC capture aborted"));
  }

  private async prepareResources(): Promise<void> {
    const contextFactory = this.options.contextFactory ?? defaultContextFactory;
    const workerFactory = this.options.workerFactory ?? defaultWorkerFactory;
    this.context = contextFactory();
    this.workerClient = new FlacWorkerClient(workerFactory(), (error) => this.fail(error));

    const workletReady = this.context.audioWorklet.addModule(this.options.workletUrl ?? "/pcm-worklet.js");
    const [initResponse] = await Promise.all([
      this.requestWorker({ type: "init" }),
      workletReady,
    ]);
    if (this.closed) {
      throw this.failure ?? new Error("FLAC capture aborted");
    }
    if (initResponse.type !== "init") {
      throw new Error(`Unexpected FLAC worker response: ${initResponse.type}`);
    }
    this.initialBlock = initResponse.init;
    if (this.context.state !== "running") {
      await this.context.resume();
    }
    if (this.closed) {
      throw this.failure ?? new Error("FLAC capture aborted");
    }

    this.source = this.context.createMediaStreamSource(this.options.stream as MediaStream);
    this.node = new AudioWorkletNode(this.context, "solocast-pcm", {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
      processorOptions: {
        inputSampleRate: this.context.sampleRate,
        outputSampleRate: OUTPUT_SAMPLE_RATE,
        blockSamples: OUTPUT_BLOCK_SAMPLES,
      },
    });
    this.node.port.onmessage = this.onWorkletMessage;
    this.node.addEventListener("processorerror", this.onProcessorError);
  }

  private async activateCapture(): Promise<void> {
    if (!this.initialBlock || !this.node || !this.source || !this.context || this.closed) {
      throw this.failure ?? new Error("FLAC capture is not prepared");
    }
    await this.writer.send(this.initialBlock);
    if (this.closed) {
      throw this.failure ?? new Error("FLAC capture aborted");
    }
    this.options.channel.addEventListener("error", this.onChannelError);
    this.options.channel.addEventListener("close", this.onChannelClose);
    this.workletActive = true;
    this.source.connect(this.node);
    this.node.connect(this.context.destination);
  }

  private async finalize(): Promise<void> {
    await this.start();
    if (!this.node || this.closed) {
      throw this.failure ?? new Error("FLAC AudioWorklet is unavailable");
    }

    const flushed = new Promise<void>((resolve, reject) => {
      this.flushWaiter = { resolve, reject };
    });
    try {
      this.node.port.postMessage({ type: "flush" });
    } catch (cause) {
      this.flushWaiter = undefined;
      throw cause;
    }
    await flushed;
    await this.pump.drain();
    if (this.closed) {
      throw this.failure ?? new Error("FLAC capture aborted");
    }

    const response = await this.requestWorker({ type: "finish" });
    if (response.type !== "finished") {
      throw new Error(`Unexpected FLAC worker response: ${response.type}`);
    }
    for (const block of response.blocks) {
      await this.writer.send(block);
    }
    await this.writer.finish(response.sampleIndex);
    if (this.closed) {
      throw this.failure ?? new Error("FLAC capture aborted");
    }

    this.finished = true;
    this.closed = true;
    this.workletActive = false;
    this.dispose();
  }

  private requestWorker(command: FlacWorkerCommand): Promise<FlacWorkerResponse> {
    const client = this.workerClient;
    if (!client || this.closed) {
      return Promise.reject(this.failure ?? new Error("FLAC worker is unavailable"));
    }
    return client.request(command);
  }

  private fail(cause: Error): void {
    if (this.closed) {
      return;
    }
    this.failure = cause;
    this.close(cause);
    this.options.onError(cause);
  }

  private close(error: Error): void {
    this.closed = true;
    this.workletActive = false;
    this.pump.close(error);
    this.workerClient?.rejectPending(error);
    const flushing = this.flushWaiter;
    this.flushWaiter = undefined;
    flushing?.reject(error);
    this.writer.abort();
    this.dispose();
  }

  private dispose(): void {
    this.options.channel.removeEventListener("error", this.onChannelError);
    this.options.channel.removeEventListener("close", this.onChannelClose);
    if (this.node) {
      this.node.port.onmessage = null;
      this.node.removeEventListener("processorerror", this.onProcessorError);
      try {
        this.node.disconnect();
      } catch {
        // The node may not have been connected yet.
      }
      this.node.port.close();
      this.node = undefined;
    }
    if (this.source) {
      try {
        this.source.disconnect();
      } catch {
        // The source may not have been connected yet.
      }
      this.source = undefined;
    }
    if (this.workerClient) {
      this.workerClient.close(this.failure ?? new Error("FLAC capture disposed"));
      this.workerClient = undefined;
    }
    stopTracks(this.options.stream);
    const activeContext = this.context;
    this.context = undefined;
    if (activeContext && activeContext.state !== "closed") {
      try {
        void activeContext.close().catch(() => undefined);
      } catch {
        // Closing an already-interrupted context is best effort.
      }
    }
  }
}

export function createFlacCapture(options: FlacCaptureOptions): BrowserFlacCapture {
  return new FlacCapture(options);
}

function defaultContextFactory(): AudioContext {
  const scope = globalThis as typeof globalThis & {
    webkitAudioContext?: typeof AudioContext;
  };
  const Context = globalThis.AudioContext ?? scope.webkitAudioContext;
  if (!Context) {
    throw new Error("AudioContext is unavailable");
  }
  return new Context({ sampleRate: OUTPUT_SAMPLE_RATE });
}

function defaultWorkerFactory(): Worker {
  return new Worker("/flac-worker.js");
}
