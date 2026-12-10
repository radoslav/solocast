import { describe, expect, test } from "vitest";
import { FRAME_BYTES, FRAME_CHANNELS, SAMPLE_RATE } from "../shared/constants.ts";
import { fadeFrame } from "./fade.ts";
import { createMemoryPlayback, paplayArgs } from "./playback.ts";

describe("paplayArgs", () => {
  test("builds raw paplay arguments for the default latency", () => {
    expect(paplayArgs(80)).toEqual([
      "paplay",
      "--playback",
      "--raw",
      "--format=s16le",
      `--rate=${SAMPLE_RATE}`,
      `--channels=${FRAME_CHANNELS}`,
      "--latency-msec=80",
    ]);
  });

  test("uses the requested latency", () => {
    expect(paplayArgs(120)).toContain("--latency-msec=120");
  });
});

describe("createMemoryPlayback", () => {
  test("memory sink records pcm until abort", () => {
    const sink = createMemoryPlayback();
    sink.write(Buffer.from([1, 2]));
    expect(sink.frames).toEqual([Buffer.from([1, 2])]);
    expect(sink.aborted).toBe(false);
    sink.abort();
    sink.write(Buffer.from([3]));
    expect(sink.frames).toHaveLength(1);
    expect(sink.aborted).toBe(true);
  });
});

describe("fadeFrame", () => {
  test("ramps the first 96 samples from silence to full and back to zero", () => {
    const pcm = Buffer.alloc(FRAME_BYTES);
    for (let i = 0; i < FRAME_BYTES; i += 4) {
      pcm.writeInt16LE(1000, i);
      pcm.writeInt16LE(-800, i + 2);
    }
    const fadedIn = fadeFrame(pcm, "in", [0, 0]);
    expect(pcm.readInt16LE(0)).toBe(1000);
    expect(fadedIn.readInt16LE(0)).toBe(0);
    expect(fadedIn.readInt16LE(2)).toBe(0);
    expect(fadedIn.readInt16LE(95 * 4)).toBe(1000);
    expect(fadedIn.readInt16LE(95 * 4 + 2)).toBe(-800);
    const fadedOut = fadeFrame(Buffer.alloc(FRAME_BYTES), "out", [1000, -800]);
    expect(fadedOut.readInt16LE(0)).toBe(1000);
    expect(fadedOut.readInt16LE(2)).toBe(-800);
    expect(fadedOut.readInt16LE(95 * 4)).toBe(0);
    expect(fadedOut.readInt16LE(95 * 4 + 2)).toBe(0);
    expect(fadedOut.readInt16LE(96 * 4)).toBe(0);
  });
});
