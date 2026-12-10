/// <reference lib="dom" />
import {
  createFlacEncoder,
  type FlacAudioBlock,
  type FlacEncoder,
  type FlacInitBlock,
  type FlacModule,
} from "../../shared/flac-codec.ts";
import { FLAC_INIT_TIMEOUT_MS } from "../../shared/constants.ts";
import { asError, isRecord } from "../../shared/guards.ts";

declare function importScripts(...urls: string[]): void;

export type FlacWorkerRequest =
  | { id: number; type: "init" }
  | { id: number; type: "encode"; pcm: ArrayBuffer }
  | { id: number; type: "finish" }
  | { id: number; type: "abort" };

export type FlacWorkerResponse =
  | { id: number; type: "init"; init: FlacInitBlock }
  | { id: number; type: "encoded"; blocks: FlacAudioBlock[] }
  | { id: number; type: "finished"; blocks: FlacAudioBlock[]; sampleIndex: bigint }
  | { id: number; type: "error"; message: string };

type WorkerFlacModule = FlacModule & {
  onAbort?: (cause: unknown) => void;
};
type FlacFactory = (variant: "wasm") => WorkerFlacModule;
type WorkerScope = {
  FLAC_SCRIPT_LOCATION?: string | Record<string, string>;
  FLAC?: FlacFactory;
  Flac?: WorkerFlacModule;
  onmessage: ((event: MessageEvent) => void) | null;
  postMessage(message: FlacWorkerResponse, transfer?: ArrayBuffer[]): void;
};

const scope = self as unknown as WorkerScope;
let encoder: FlacEncoder | undefined;
let flacModule: FlacModule | undefined;
let chain = Promise.resolve();
let finished = false;

scope.onmessage = (event: MessageEvent) => {
  const request = event.data as FlacWorkerRequest;
  chain = chain.then(() => handle(request)).catch((cause: unknown) => {
    const error = asError(cause);
    encoder?.close();
    encoder = undefined;
    scope.postMessage({ id: requestId(request), type: "error", message: error.message });
  });
};

async function handle(request: FlacWorkerRequest): Promise<void> {
  if (!isRecord(request) || !Number.isInteger(request.id) || typeof request.type !== "string") {
    throw new Error("Invalid FLAC worker request");
  }
  if (request.type === "abort") {
    encoder?.close();
    encoder = undefined;
    finished = true;
    return;
  }
  if (finished) {
    throw new Error("FLAC worker is finished");
  }
  if (request.type === "init") {
    if (encoder) {
      throw new Error("FLAC worker is already initialized");
    }
    encoder = await createFlacEncoder(await loadFlac());
    const init = encoder.init;
    scope.postMessage({ id: request.id, type: "init", init }, [arrayBuffer(init.payload)]);
    return;
  }
  if (!encoder) {
    throw new Error("FLAC worker is not initialized");
  }
  if (request.type === "encode") {
    if (!(request.pcm instanceof ArrayBuffer)) {
      throw new TypeError("FLAC worker PCM must be an ArrayBuffer");
    }
    const blocks = encoder.encode(new Uint8Array(request.pcm));
    scope.postMessage({ id: request.id, type: "encoded", blocks }, blockTransfers(blocks));
    return;
  }
  if (request.type === "finish") {
    const active = encoder;
    const blocks = active.finish();
    const sampleIndex = active.sampleIndex;
    active.close();
    encoder = undefined;
    finished = true;
    scope.postMessage({ id: request.id, type: "finished", blocks, sampleIndex }, blockTransfers(blocks));
    return;
  }
  throw new Error(`Unknown FLAC worker request: ${String((request as { type?: unknown }).type)}`);
}

async function loadFlac(): Promise<FlacModule> {
  if (flacModule) {
    return flacModule;
  }
  // The three-entry browser build serves the classic worker and these libflacjs
  // assets from the same directory. FLAC_SCRIPT_LOCATION also locates the WASM.
  scope.FLAC_SCRIPT_LOCATION = "./";
  importScripts("libflac.min.wasm.js");
  const candidate = scope.FLAC ? scope.FLAC("wasm") : scope.Flac;
  if (!candidate) {
    throw new Error("libflacjs did not expose FLAC or Flac");
  }
  await new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const previousAbort = candidate.onAbort;
    const cleanup = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      candidate.off("ready", onReady);
      candidate.off("error", onError);
      candidate.onAbort = previousAbort;
    };
    const onReady = () => {
      cleanup();
      resolve();
    };
    const onError = (event: unknown) => {
      cleanup();
      reject(flacWorkerError(event));
    };
    candidate.on("ready", onReady);
    candidate.on("error", onError);
    candidate.onAbort = (cause: unknown) => {
      previousAbort?.(cause);
      onError(cause);
    };
    timer = setTimeout(() => onError(new Error("FLAC WASM initialization timeout")), FLAC_INIT_TIMEOUT_MS);
    if (candidate.isReady()) {
      onReady();
    }
  });
  flacModule = candidate;
  return candidate;
}

function flacWorkerError(cause: unknown): Error {
  if (cause instanceof Error) {
    return cause;
  }
  if (typeof cause === "string" && cause) {
    return new Error(cause);
  }
  return new Error("FLAC WASM initialization failed");
}

function blockTransfers(blocks: FlacAudioBlock[]): ArrayBuffer[] {
  return blocks.map((block) => arrayBuffer(block.payload));
}

function arrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer as ArrayBuffer;
}

function requestId(request: unknown): number {
  return isRecord(request) && typeof request.id === "number" ? request.id : -1;
}
