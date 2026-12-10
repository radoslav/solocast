/// <reference lib="dom" />
import { afterAll, beforeAll, expect, test } from "vitest";
import { restoreGlobals, stubGlobal } from "./test-globals.ts";

type PcmMessage = { type: "pcm"; sampleCount: number; pcm: ArrayBuffer };

class FakePort {
  onmessage: ((event: { data: unknown }) => void) | null = null;
  readonly messages: Array<PcmMessage | { type: string }> = [];

  postMessage(message: PcmMessage | { type: string }): void {
    this.messages.push(message);
  }
}

class FakeProcessorBase {
  readonly port = new FakePort();
}

type Processor = {
  readonly port: FakePort;
  process(inputs: Float32Array[][]): boolean;
};

let Processor: new (options?: AudioWorkletNodeOptions) => Processor;

beforeAll(async () => {
  stubGlobal("AudioWorkletProcessor", FakeProcessorBase);
  stubGlobal("sampleRate", 48_000);
  stubGlobal("registerProcessor", (name: string, processor: typeof Processor) => {
    expect(name).toBe("solocast-pcm");
    Processor = processor;
  });
  await import("./pcm-worklet.ts");
});

afterAll(() => {
  restoreGlobals();
});

function create(inputSampleRate: number): Processor {
  return new Processor({ processorOptions: { inputSampleRate } });
}

function pcm(processor: Processor): PcmMessage[] {
  return processor.port.messages.filter((message): message is PcmMessage => message.type === "pcm");
}

function stereoSamples(message: PcmMessage): Array<[number, number]> {
  const view = new DataView(message.pcm);
  return Array.from({ length: message.sampleCount }, (_, index) => [
    view.getInt16(index * 4, true),
    view.getInt16(index * 4 + 2, true),
  ]);
}

test("48 kHz stereo input is clipped and encoded as s16le", () => {
  const processor = create(48_000);
  processor.process([[
    Float32Array.from([0.5, 2]),
    Float32Array.from([-1, -2]),
  ]]);
  processor.port.onmessage?.({ data: { type: "flush" } });
  const blocks = pcm(processor);
  expect(blocks).toHaveLength(1);
  expect(stereoSamples(blocks[0]!)).toEqual([
    [16_384, -32_768],
    [32_767, -32_768],
  ]);
  expect(processor.port.messages.at(-1)?.type).toBe("flushed");
});

test("mono input is duplicated and NaN is converted to silence", () => {
  const processor = create(48_000);
  processor.process([[Float32Array.from([Number.NaN, 0.25])]]);
  processor.port.onmessage?.({ data: { type: "flush" } });
  expect(stereoSamples(pcm(processor)[0]!)).toEqual([
    [0, 0],
    [8_192, 8_192],
  ]);
});

test("24 kHz input is linearly resampled to 48 kHz including the final tail", () => {
  const processor = create(24_000);
  processor.process([[Float32Array.from([0, 1])]]);
  processor.port.onmessage?.({ data: { type: "flush" } });
  expect(stereoSamples(pcm(processor)[0]!)).toEqual([
    [0, 0],
    [16_384, 16_384],
    [32_767, 32_767],
    [32_767, 32_767],
  ]);
});

test("96 kHz input is downsampled to 48 kHz", () => {
  const processor = create(96_000);
  processor.process([[Float32Array.from([0, 0.25, 0.5, 0.75])]]);
  processor.port.onmessage?.({ data: { type: "flush" } });
  expect(stereoSamples(pcm(processor)[0]!)).toEqual([
    [0, 0],
    [16_384, 16_384],
  ]);
});

test("resampling preserves interpolation across input quanta", () => {
  const processor = create(24_000);
  processor.process([[Float32Array.from([0, 1])]]);
  processor.process([[Float32Array.from([0])]]);
  processor.port.onmessage?.({ data: { type: "flush" } });
  expect(stereoSamples(pcm(processor)[0]!)).toEqual([
    [0, 0],
    [16_384, 16_384],
    [32_767, 32_767],
    [16_384, 16_384],
    [0, 0],
    [0, 0],
  ]);
});
