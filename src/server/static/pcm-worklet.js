(() => {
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
  var FLAC_HIGH_WATERMARK_BYTES = 1024 * 1024;
  var FLAC_LOW_WATERMARK_BYTES = 256 * 1024;

  // src/shared/guards.ts
  function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
  }

  // src/server/frontend/pcm-worklet.ts
  var OUTPUT_SAMPLE_RATE = SAMPLE_RATE;
  var OUTPUT_CHANNELS = FRAME_CHANNELS;
  var OUTPUT_BLOCK_SAMPLES = PCM_BLOCK_SAMPLES;
  var RENDER_QUANTUM_SAMPLES = 128;

  class SolocastPcmProcessor extends AudioWorkletProcessor {
    ratio;
    buffer = new Uint8Array(OUTPUT_BLOCK_SAMPLES * BYTES_PER_SAMPLE_FRAME);
    bufferedSamples = 0;
    inputFrames = 0;
    outputFrames = 0;
    tail;
    tailIndex = 0;
    active = true;
    constructor(options) {
      super(options);
      const processorOptions = options?.processorOptions;
      const inputRate = processorOptions?.inputSampleRate;
      const resolvedInputRate = typeof inputRate === "number" ? inputRate : sampleRate;
      if (!Number.isFinite(resolvedInputRate) || resolvedInputRate <= 0) {
        throw new Error(`Invalid AudioContext sample rate: ${String(resolvedInputRate)}`);
      }
      this.ratio = resolvedInputRate / OUTPUT_SAMPLE_RATE;
      this.port.onmessage = (event) => {
        if (isRecord(event.data) && event.data.type === "flush") {
          this.flush();
        }
      };
    }
    process(inputs) {
      if (!this.active) {
        return false;
      }
      const input = inputs[0] ?? [];
      const left = input[0];
      const right = input[1];
      const frameCount = left?.length ?? RENDER_QUANTUM_SAMPLES;
      if (frameCount === 0) {
        return true;
      }
      const hasTail = this.tail !== undefined;
      const history = hasTail ? 1 : 0;
      const combined = new Float32Array((frameCount + history) * OUTPUT_CHANNELS);
      const startIndex = hasTail ? this.tailIndex : this.inputFrames;
      if (this.tail) {
        combined.set(this.tail, 0);
      }
      const offset = history * OUTPUT_CHANNELS;
      for (let frame = 0;frame < frameCount; frame += 1) {
        const leftSample = left?.[frame] ?? 0;
        const rightSample = input.length === 1 ? leftSample : right?.[frame] ?? 0;
        combined[offset + frame * 2] = leftSample;
        combined[offset + frame * 2 + 1] = rightSample;
      }
      const endIndex = startIndex + frameCount + history;
      this.emitAvailable(combined, startIndex, endIndex, false);
      this.tail = combined.slice(combined.length - OUTPUT_CHANNELS);
      this.tailIndex = endIndex - 1;
      this.inputFrames += frameCount;
      return true;
    }
    emitAvailable(combined, startIndex, endIndex, final) {
      while (this.active) {
        const position = this.outputFrames * this.ratio;
        const base = Math.floor(position);
        if (base >= endIndex) {
          return;
        }
        if (base < startIndex) {
          throw new Error("PCM resampler lost input history");
        }
        const fraction = position - base;
        if (!final && fraction !== 0 && base + 1 >= endIndex) {
          return;
        }
        const nextBase = Math.min(base + 1, endIndex - 1);
        const leftIndex = (base - startIndex) * OUTPUT_CHANNELS;
        const rightIndex = (nextBase - startIndex) * OUTPUT_CHANNELS;
        const left = interpolate(combined[leftIndex] ?? 0, combined[rightIndex] ?? 0, fraction);
        const right = interpolate(combined[leftIndex + 1] ?? 0, combined[rightIndex + 1] ?? 0, fraction);
        this.writeSampleFrame(left, right);
        this.outputFrames += 1;
      }
    }
    writeSampleFrame(left, right) {
      const offset = this.bufferedSamples * BYTES_PER_SAMPLE_FRAME;
      writeInt16LE(this.buffer, offset, toInt16(left));
      writeInt16LE(this.buffer, offset + 2, toInt16(right));
      this.bufferedSamples += 1;
      if (this.bufferedSamples === OUTPUT_BLOCK_SAMPLES) {
        this.postBlock(this.buffer, OUTPUT_BLOCK_SAMPLES);
        this.buffer = new Uint8Array(OUTPUT_BLOCK_SAMPLES * BYTES_PER_SAMPLE_FRAME);
        this.bufferedSamples = 0;
      }
    }
    flush() {
      if (!this.active) {
        return;
      }
      if (this.tail) {
        this.emitAvailable(this.tail, this.tailIndex, this.inputFrames, true);
      }
      if (this.bufferedSamples > 0) {
        const finalBuffer = this.buffer.slice(0, this.bufferedSamples * BYTES_PER_SAMPLE_FRAME);
        this.postBlock(finalBuffer, this.bufferedSamples);
        this.bufferedSamples = 0;
      }
      this.active = false;
      this.port.postMessage({ type: "flushed", inputFrames: this.inputFrames, outputFrames: this.outputFrames });
    }
    postBlock(buffer, sampleCount) {
      const message = {
        type: "pcm",
        sampleCount,
        pcm: buffer.buffer
      };
      this.port.postMessage(message, [message.pcm]);
    }
  }
  function interpolate(left, right, fraction) {
    return left + (right - left) * fraction;
  }
  function toInt16(sample) {
    const finite = Number.isNaN(sample) ? 0 : sample;
    const clipped = Math.max(-1, Math.min(1, finite));
    return Math.round(clipped < 0 ? clipped * 32768 : clipped * 32767);
  }
  function writeInt16LE(bytes, offset, value) {
    bytes[offset] = value & 255;
    bytes[offset + 1] = value >> 8 & 255;
  }
  registerProcessor("solocast-pcm", SolocastPcmProcessor);
})();
