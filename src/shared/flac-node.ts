import { createRequire } from "node:module";
import { FLAC_INIT_TIMEOUT_MS } from "./constants.ts";
import { createFlacDecoder, createFlacEncoder, type FlacDecoder, type FlacEncoder, type FlacModule } from "./flac-codec.ts";

const require = createRequire(import.meta.url);
type NodeFlacModule = FlacModule & { onAbort?: (cause: unknown) => void };
let loadModule: Promise<FlacModule> | undefined;

export function loadNodeFlac(): Promise<FlacModule> {
  if (loadModule) {
    return loadModule;
  }
  const pending = loadFlacModule();
  loadModule = pending;
  void pending.catch(() => {
    if (loadModule === pending) {
      loadModule = undefined;
    }
  });
  return pending;
}

async function loadFlacModule(): Promise<FlacModule> {
  let resolveReady!: () => void;
  let rejectReady!: (err: Error) => void;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let flac: NodeFlacModule | undefined;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
    timer = setTimeout(() => reject(new Error("FLAC WASM initialization timeout")), FLAC_INIT_TIMEOUT_MS);
  });
  void ready.catch(() => undefined);
  const fail = (cause: unknown) => rejectReady(flacError(cause));
  let onReady: (() => void) | undefined;
  let onError: ((event: unknown) => void) | undefined;
  let previousAbort: ((cause: unknown) => void) | undefined;
  let restoreWasm: (() => void) | undefined;
  try {
    const constructed = constructWasmModule(fail);
    flac = constructed.module;
    restoreWasm = constructed.restore;
    onReady = () => resolveReady();
    onError = (event) => fail(event);
    flac.on("ready", onReady);
    flac.on("error", onError);
    previousAbort = flac.onAbort;
    flac.onAbort = (cause: unknown) => {
      previousAbort?.(cause);
      fail(cause);
    };
    if (flac.isReady()) {
      resolveReady();
    }
    await ready;
    return flac;
  } catch (err) {
    invalidateFlacModules();
    throw err;
  } finally {
    restoreWasm?.();
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    if (flac) {
      if (onReady) {
        flac.off("ready", onReady);
      }
      if (onError) {
        flac.off("error", onError);
      }
      flac.onAbort = previousAbort;
    }
  }
}

function invalidateFlacModules(): void {
  for (const id of ["libflacjs", "libflacjs/dist/libflac.wasm.js"]) {
    try {
      delete require.cache[require.resolve(id)];
    } catch {
      // A failed initialization may not have completed module resolution.
    }
  }
}

function constructWasmModule(onFailure: (cause: unknown) => void): { module: NodeFlacModule; restore: () => void } {
  const instantiate = WebAssembly.instantiate;
  const instantiateStreaming = WebAssembly.instantiateStreaming;
  const restore = () => {
    WebAssembly.instantiate = instantiate;
    WebAssembly.instantiateStreaming = instantiateStreaming;
  };
  const wrap = (original: (...args: any[]) => unknown) => (...args: any[]) => {
    const pending = () => new Promise<never>(() => {});
    try {
      return Promise.resolve(original(...args)).catch((cause) => {
        // Prevent old Emscripten from turning a rejected instantiation into an
        // asynchronous abort() and an unhandled RuntimeError.
        onFailure(cause);
        return pending();
      });
    } catch (cause) {
      onFailure(cause);
      return pending();
    }
  };
  WebAssembly.instantiate = wrap(instantiate) as typeof WebAssembly.instantiate;
  WebAssembly.instantiateStreaming = undefined as unknown as typeof WebAssembly.instantiateStreaming;
  try {
    const factory = require("libflacjs") as (variant?: string) => NodeFlacModule;
    return { module: factory("release.wasm"), restore };
  } catch (err) {
    restore();
    throw err;
  }
}

function flacError(cause: unknown): Error {
  if (cause instanceof Error) {
    return cause;
  }
  if (typeof cause === "string" && cause) {
    return new Error(cause);
  }
  return new Error("FLAC WASM initialization failed");
}

export function createNodeFlacEncoder(): Promise<FlacEncoder> {
  return loadNodeFlac().then(createFlacEncoder);
}

export function createNodeFlacDecoder(): Promise<FlacDecoder> {
  return loadNodeFlac().then(createFlacDecoder);
}
