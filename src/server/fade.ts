import { FRAME_BYTES } from "../shared/constants.ts";

const FADE_SAMPLES = 96;

export function fadeFrame(pcm: Buffer, edge: "in" | "out", last: readonly [number, number]): Buffer {
  const out = Buffer.alloc(FRAME_BYTES);
  const denom = FADE_SAMPLES - 1;
  const samples = Math.min(FADE_SAMPLES, Math.floor(out.length / 4));
  if (edge === "in") {
    pcm.copy(out, 0, 0, Math.min(pcm.length, FRAME_BYTES));
    for (let i = 0; i < samples; i++) {
      const gain = i / denom;
      const offset = i * 4;
      out.writeInt16LE(scaleSample(out.readInt16LE(offset), gain), offset);
      out.writeInt16LE(scaleSample(out.readInt16LE(offset + 2), gain), offset + 2);
    }
    return out;
  }
  for (let i = 0; i < samples; i++) {
    const gain = (denom - i) / denom;
    const offset = i * 4;
    out.writeInt16LE(scaleSample(last[0], gain), offset);
    out.writeInt16LE(scaleSample(last[1], gain), offset + 2);
  }
  return out;
}

function scaleSample(sample: number, gain: number): number {
  return Math.round(sample * gain);
}
