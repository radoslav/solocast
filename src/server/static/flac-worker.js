(() => {
  var __defProp = Object.defineProperty;
  var __getOwnPropNames = Object.getOwnPropertyNames;
  var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
  var __hasOwnProp = Object.prototype.hasOwnProperty;
  function __accessProp(key) {
    return this[key];
  }
  var __toCommonJS = (from) => {
    var entry = (__moduleCache ??= new WeakMap).get(from), desc;
    if (entry)
      return entry;
    entry = __defProp({}, "__esModule", { value: true });
    if (from && typeof from === "object" || typeof from === "function") {
      for (var key of __getOwnPropNames(from))
        if (!__hasOwnProp.call(entry, key))
          __defProp(entry, key, {
            get: __accessProp.bind(from, key),
            enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable
          });
    }
    __moduleCache.set(from, entry);
    return entry;
  };
  var __moduleCache;

  // src/server/frontend/flac-worker.ts
  var exports_flac_worker = {};

  // src/shared/constants.ts
  var SAMPLE_RATE = 48000;
  var FRAME_CHANNELS = 2;
  var FRAME_BITS = 16;
  var FRAME_SAMPLES = 960;
  var FRAME_BYTES = FRAME_SAMPLES * FRAME_CHANNELS * (FRAME_BITS / 8);
  var BYTES_PER_SAMPLE_FRAME = FRAME_CHANNELS * (FRAME_BITS / 8);
  var PCM_BLOCK_SAMPLES = 4096;
  var OPUS_BITRATE = 128000;
  var OPUS_FMTP = `minptime=10;useinbandfec=1;stereo=1;sprop-stereo=1;maxaveragebitrate=${OPUS_BITRATE}`;
  var BROWSER_FMTP = `${OPUS_FMTP};usedtx=0`;
  var FLAC_BLOCK_SAMPLES = PCM_BLOCK_SAMPLES;
  var FLAC_HIGH_WATERMARK_BYTES = 1024 * 1024;
  var FLAC_LOW_WATERMARK_BYTES = 256 * 1024;
  var FLAC_INIT_TIMEOUT_MS = 1e4;

  // src/shared/guards.ts
  function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
  }
  function asError(cause) {
    return cause instanceof Error ? cause : new Error(String(cause));
  }

  // src/shared/flac-codec.ts
  var FLAC_SAMPLE_RATE = SAMPLE_RATE;
  var FLAC_CHANNELS = FRAME_CHANNELS;
  var FLAC_BITS_PER_SAMPLE = FRAME_BITS;
  var FLAC_BYTES_PER_SAMPLE_FRAME = BYTES_PER_SAMPLE_FRAME;
  var FLAC_COMPRESSION_LEVEL = 5;
  var FLAC_BLOCK_SIZE = FLAC_BLOCK_SAMPLES;
  var MAX_SAFE_SAMPLE_INDEX = BigInt(Number.MAX_SAFE_INTEGER);
  var EMPTY_BYTES = new Uint8Array;
  async function createFlacEncoder(flac) {
    await waitForReady(flac);
    return new LowLevelFlacEncoder(flac);
  }
  async function waitForReady(flac) {
    if (flac.isReady())
      return;
    await new Promise((resolve) => {
      const ready = () => {
        flac.off("ready", ready);
        resolve();
      };
      flac.on("ready", ready);
      if (flac.isReady())
        ready();
    });
  }

  class LowLevelFlacEncoder {
    flac;
    init;
    id = 0;
    closed = false;
    finished = false;
    initComplete = false;
    failure;
    callbackError;
    output;
    initParts = [];
    submittedSamples = 0n;
    emittedSamples = 0n;
    currentFrame = 0;
    constructor(flac) {
      this.flac = flac;
      this.id = flac.create_libflac_encoder(FLAC_SAMPLE_RATE, FLAC_CHANNELS, FLAC_BITS_PER_SAMPLE, FLAC_COMPRESSION_LEVEL, 0, false, FLAC_BLOCK_SIZE);
      if (this.id === 0)
        throw new Error("libFLAC encoder creation failed");
      try {
        const status = flac.init_encoder_stream(this.id, this.onWrite);
        this.throwCallbackError();
        if (status !== 0)
          throw new Error(`libFLAC encoder initialization failed: ${status}`);
        const payload = concatBytes(this.initParts);
        validateNativeFlacInit(payload);
        this.init = { type: "init", sampleIndex: 0n, sampleCount: 0, payload };
        this.initParts = [];
        this.initComplete = true;
      } catch (cause) {
        flac.FLAC__stream_encoder_delete(this.id);
        this.id = 0;
        this.closed = true;
        throw cause;
      }
    }
    get sampleIndex() {
      return this.emittedSamples;
    }
    encode(pcm) {
      this.assertCanProcess();
      if (pcm.byteLength % FLAC_BYTES_PER_SAMPLE_FRAME !== 0) {
        throw new RangeError("PCM byte length must be a multiple of 4 (s16le stereo)");
      }
      const sampleCount = pcm.byteLength / FLAC_BYTES_PER_SAMPLE_FRAME;
      if (this.submittedSamples + BigInt(sampleCount) > MAX_SAFE_SAMPLE_INDEX) {
        throw new RangeError("PCM sample index exceeds the safe integer range");
      }
      if (sampleCount === 0)
        return [];
      const samples = pcmToInt32(pcm, sampleCount);
      const output = [];
      this.output = output;
      this.callbackError = undefined;
      this.submittedSamples += BigInt(sampleCount);
      try {
        const ok = this.flac.FLAC__stream_encoder_process_interleaved(this.id, samples, sampleCount);
        this.throwCallbackError();
        if (!ok) {
          throw new Error(`libFLAC encoding failed: ${this.flac.FLAC__stream_encoder_get_state(this.id)}`);
        }
        return output;
      } catch (cause) {
        this.failure = asError(cause);
        throw this.failure;
      } finally {
        this.output = undefined;
      }
    }
    finish() {
      this.assertCanProcess();
      const output = [];
      this.output = output;
      this.callbackError = undefined;
      try {
        const ok = this.flac.FLAC__stream_encoder_finish(this.id);
        this.throwCallbackError();
        if (!ok) {
          throw new Error(`libFLAC encoder finish failed: ${this.flac.FLAC__stream_encoder_get_state(this.id)}`);
        }
        if (this.emittedSamples !== this.submittedSamples) {
          throw new Error(`libFLAC lost PCM samples: submitted ${this.submittedSamples}, emitted ${this.emittedSamples}`);
        }
        this.finished = true;
        return output;
      } catch (cause) {
        this.failure = asError(cause);
        throw this.failure;
      } finally {
        this.output = undefined;
      }
    }
    close() {
      if (this.closed)
        return;
      this.closed = true;
      this.output = undefined;
      this.initParts = [];
      const id = this.id;
      this.id = 0;
      if (id !== 0)
        this.flac.FLAC__stream_encoder_delete(id);
    }
    assertCanProcess() {
      if (this.closed)
        throw new Error("FLAC encoder is closed");
      if (this.finished)
        throw new Error("FLAC encoder is already finished");
      if (this.failure)
        throw this.failure;
    }
    onWrite = (data, numberOfBytes, samples, currentFrame) => {
      if (this.closed)
        return false;
      try {
        if (!Number.isInteger(numberOfBytes) || numberOfBytes <= 0 || numberOfBytes > data.byteLength) {
          throw new Error(`Invalid libFLAC encoder byte count: ${numberOfBytes}`);
        }
        const payload = data.slice(0, numberOfBytes);
        if (samples === 0) {
          if (this.initComplete)
            throw new Error("Unexpected FLAC metadata after encoding started");
          this.initParts.push(payload);
          return;
        }
        if (!this.initComplete || !this.output)
          throw new Error("FLAC audio callback is not active");
        if (!Number.isInteger(samples) || samples < 1 || samples > FLAC_BLOCK_SIZE) {
          throw new Error(`Invalid libFLAC encoder sample count: ${samples}`);
        }
        if (currentFrame !== this.currentFrame) {
          throw new Error(`Unexpected libFLAC frame number: ${currentFrame}, expected ${this.currentFrame}`);
        }
        if (this.emittedSamples + BigInt(samples) > MAX_SAFE_SAMPLE_INDEX) {
          throw new RangeError("FLAC sample index exceeds the safe integer range");
        }
        this.output.push({
          type: "audio",
          sampleIndex: this.emittedSamples,
          sampleCount: samples,
          payload
        });
        this.emittedSamples += BigInt(samples);
        this.currentFrame += 1;
      } catch (cause) {
        this.callbackError = asError(cause);
        return false;
      }
    };
    throwCallbackError() {
      if (this.callbackError)
        throw this.callbackError;
    }
  }
  function pcmToInt32(pcm, sampleCount) {
    const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
    const samples = new Int32Array(sampleCount * FLAC_CHANNELS);
    for (let index = 0;index < samples.length; index += 1) {
      samples[index] = view.getInt16(index * 2, true);
    }
    return samples;
  }
  function validateNativeFlacInit(payload) {
    if (payload.byteLength < 42 || payload[0] !== 102 || payload[1] !== 76 || payload[2] !== 97 || payload[3] !== 67) {
      throw new Error("FLAC init payload must start with native fLaC and STREAMINFO");
    }
    let offset = 4;
    let blockIndex = 0;
    let isLast = false;
    while (!isLast) {
      if (offset + 4 > payload.byteLength)
        throw new Error("Truncated FLAC metadata header");
      const header = payload[offset];
      const type = header & 127;
      const length = payload[offset + 1] << 16 | payload[offset + 2] << 8 | payload[offset + 3];
      const dataOffset = offset + 4;
      const end = dataOffset + length;
      if (end > payload.byteLength)
        throw new Error("Truncated FLAC metadata block");
      if (blockIndex === 0) {
        if (type !== 0 || length !== 34)
          throw new Error("First FLAC metadata block must be STREAMINFO");
        validateStreamInfo(payload, dataOffset);
      } else if (type === 0) {
        throw new Error("FLAC contains a duplicate STREAMINFO block");
      }
      offset = end;
      blockIndex += 1;
      isLast = (header & 128) !== 0;
    }
    if (offset !== payload.byteLength)
      throw new Error("FLAC init payload has trailing bytes");
  }
  function validateStreamInfo(payload, offset) {
    const packed = offset + 10;
    const sampleRate = payload[packed] << 12 | payload[packed + 1] << 4 | payload[packed + 2] >> 4;
    const channels = ((payload[packed + 2] & 14) >> 1) + 1;
    const bitsPerSample = ((payload[packed + 2] & 1) << 4 | payload[packed + 3] >> 4) + 1;
    if (sampleRate !== FLAC_SAMPLE_RATE || channels !== FLAC_CHANNELS || bitsPerSample !== FLAC_BITS_PER_SAMPLE) {
      throw new Error("FLAC STREAMINFO must specify 48000 Hz, 2 channels, and 16 bits per sample");
    }
  }
  function concatBytes(parts) {
    let length = 0;
    for (const part of parts)
      length += part.byteLength;
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const part of parts) {
      bytes.set(part, offset);
      offset += part.byteLength;
    }
    return bytes;
  }

  // src/server/frontend/flac-worker.ts
  var scope = self;
  var encoder;
  var flacModule;
  var chain = Promise.resolve();
  var finished = false;
  scope.onmessage = (event) => {
    const request = event.data;
    chain = chain.then(() => handle(request)).catch((cause) => {
      const error = asError(cause);
      encoder?.close();
      encoder = undefined;
      scope.postMessage({ id: requestId(request), type: "error", message: error.message });
    });
  };
  async function handle(request) {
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
    throw new Error(`Unknown FLAC worker request: ${String(request.type)}`);
  }
  async function loadFlac() {
    if (flacModule) {
      return flacModule;
    }
    scope.FLAC_SCRIPT_LOCATION = "./";
    importScripts("libflac.min.wasm.js");
    const candidate = scope.FLAC ? scope.FLAC("wasm") : scope.Flac;
    if (!candidate) {
      throw new Error("libflacjs did not expose FLAC or Flac");
    }
    await new Promise((resolve, reject) => {
      let timer;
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
      const onError = (event) => {
        cleanup();
        reject(flacWorkerError(event));
      };
      candidate.on("ready", onReady);
      candidate.on("error", onError);
      candidate.onAbort = (cause) => {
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
  function flacWorkerError(cause) {
    if (cause instanceof Error) {
      return cause;
    }
    if (typeof cause === "string" && cause) {
      return new Error(cause);
    }
    return new Error("FLAC WASM initialization failed");
  }
  function blockTransfers(blocks) {
    return blocks.map((block) => arrayBuffer(block.payload));
  }
  function arrayBuffer(bytes) {
    return bytes.buffer;
  }
  function requestId(request) {
    return isRecord(request) && typeof request.id === "number" ? request.id : -1;
  }
})();
