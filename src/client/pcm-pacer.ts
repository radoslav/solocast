import { FRAME_MS, frameSamplesFor } from "../shared/constants.ts";
import type { LatencyTelemetry } from "../shared/latency.ts";
import { sleep } from "../shared/sleep.ts";
import type { ClientMedia } from "./media.ts";
import type { PcmSource } from "./wav.ts";

export interface PcmSendLoopOptions {
  readonly source: PcmSource;
  readonly media: ClientMedia;
  readonly isActive: () => boolean;
  readonly onFrame: () => void;
  /** Controlled clocks for deterministic tests; production uses performance.now() and sleep(). */
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly telemetry?: LatencyTelemetry;
}

export async function runPcmSendLoop(options: PcmSendLoopOptions): Promise<void> {
  const { source, media, isActive, onFrame } = options;
  const now = options.now ?? (() => performance.now());
  const pause = options.sleep ?? sleep;
  const realtime = source.realtime === true;
  const frameMs = source.frameMs ?? FRAME_MS;
  const frameSamples = frameSamplesFor(frameMs);
  let started = now();
  let sentIndex = 0;
  let captureIndex = 0;
  while (isActive()) {
    if (realtime) {
      let delay = started + sentIndex * frameMs - now();
      if (delay < -200) {
        started = now() - sentIndex * frameMs;
        delay = 0;
      }
      if (sentIndex > 0 || delay > 0) {
        await pause(Math.max(0, delay));
      }
      if (!isActive()) {
        break;
      }
    }
    const frame = await source.nextFrame();
    if (!frame || !isActive()) {
      break;
    }
    const dropped = realtime ? source.takeDroppedFrames?.() ?? 0 : 0;
    captureIndex += dropped;
    if (dropped > 0) {
      media.skipDroppedFrames?.(dropped);
    }
    options.telemetry?.mark("capture.read", {
      sampleIndex: captureIndex * frameSamples,
      detail: realtime ? "live" : "file",
      value: dropped,
    });
    if (!realtime) {
      let delay = started + sentIndex * frameMs - now();
      if (delay < -200) {
        started = now() - sentIndex * frameMs;
        delay = 0;
      }
      if (delay > 0) {
        await pause(delay);
      }
    }
    if (!isActive()) {
      break;
    }
    await media.sendPcm(frame);
    onFrame();
    sentIndex += 1;
    captureIndex += 1;
  }
}
