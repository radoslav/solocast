import { frameSamplesFor, isOpusFrameSize, type OpusFrameSize } from "./constants.ts";

const PROFILE_NAMES = [
  "20-320", "20-280", "20-240", "20-200",
  "10-160", "10-140", "10-120", "10-100",
  "5-70", "5-60", "5-50", "5-40",
] as const;

export type LatencyProfileName = (typeof PROFILE_NAMES)[number];

export type NackProfile = {
  readonly delayFrames: number;
  readonly retryFrames: number;
  readonly marginFrames: number;
};

export type LatencyProfile = {
  readonly name: LatencyProfileName;
  readonly frameMs: OpusFrameSize;
  readonly frameSamples: number;
  readonly fecAllowed: boolean;
  /** Overflow threshold, not a jitter buffer. */
  readonly maxBufferMs: number;
  readonly prebufferMs: number;
  readonly playbackLatencyMs: number;
  readonly reorderWindowMs: number;
  readonly rtpIdleTimeoutMs: number;
  readonly nackSchedulerMs: number;
  readonly nack: NackProfile | null;
};

type ProfileSpec = {
  readonly frameMs: OpusFrameSize;
  readonly prebufferMs: number;
  readonly reorderWindowMs: number;
  readonly playbackLatencyMs: number;
  readonly rtpIdleTimeoutMs: number;
  readonly nack: NackProfile | null;
};

const PROFILE_SPECS: Record<LatencyProfileName, ProfileSpec> = {
  "20-320": { frameMs: 20, prebufferMs: 240, reorderWindowMs: 80, playbackLatencyMs: 80, rtpIdleTimeoutMs: 30_000, nack: { delayFrames: 2, retryFrames: 3, marginFrames: 2 } },
  "20-280": { frameMs: 20, prebufferMs: 200, reorderWindowMs: 80, playbackLatencyMs: 80, rtpIdleTimeoutMs: 30_000, nack: { delayFrames: 2, retryFrames: 3, marginFrames: 2 } },
  "20-240": { frameMs: 20, prebufferMs: 160, reorderWindowMs: 60, playbackLatencyMs: 80, rtpIdleTimeoutMs: 30_000, nack: { delayFrames: 2, retryFrames: 3, marginFrames: 1 } },
  "20-200": { frameMs: 20, prebufferMs: 120, reorderWindowMs: 40, playbackLatencyMs: 80, rtpIdleTimeoutMs: 30_000, nack: { delayFrames: 2, retryFrames: 1, marginFrames: 1 } },
  "10-160": { frameMs: 10, prebufferMs: 120, reorderWindowMs: 40, playbackLatencyMs: 40, rtpIdleTimeoutMs: 30_000, nack: { delayFrames: 1, retryFrames: 3, marginFrames: 2 } },
  "10-140": { frameMs: 10, prebufferMs: 100, reorderWindowMs: 40, playbackLatencyMs: 40, rtpIdleTimeoutMs: 30_000, nack: { delayFrames: 1, retryFrames: 3, marginFrames: 2 } },
  "10-120": { frameMs: 10, prebufferMs: 80, reorderWindowMs: 30, playbackLatencyMs: 40, rtpIdleTimeoutMs: 30_000, nack: { delayFrames: 1, retryFrames: 2, marginFrames: 2 } },
  "10-100": { frameMs: 10, prebufferMs: 60, reorderWindowMs: 20, playbackLatencyMs: 40, rtpIdleTimeoutMs: 30_000, nack: { delayFrames: 1, retryFrames: 1, marginFrames: 1 } },
  "5-70": { frameMs: 5, prebufferMs: 50, reorderWindowMs: 20, playbackLatencyMs: 20, rtpIdleTimeoutMs: 10_000, nack: null },
  "5-60": { frameMs: 5, prebufferMs: 40, reorderWindowMs: 20, playbackLatencyMs: 20, rtpIdleTimeoutMs: 10_000, nack: null },
  "5-50": { frameMs: 5, prebufferMs: 30, reorderWindowMs: 15, playbackLatencyMs: 20, rtpIdleTimeoutMs: 10_000, nack: null },
  "5-40": { frameMs: 5, prebufferMs: 20, reorderWindowMs: 10, playbackLatencyMs: 20, rtpIdleTimeoutMs: 10_000, nack: null },
};

function makeLatencyProfile(name: LatencyProfileName): LatencyProfile {
  const spec = PROFILE_SPECS[name];
  if (name !== `${spec.frameMs}-${spec.prebufferMs + spec.playbackLatencyMs}`) {
    throw new RangeError(`profile ID does not match frame and nominal receiver buffer: ${name}`);
  }
  return Object.freeze({
    ...spec,
    name,
    frameSamples: frameSamplesFor(spec.frameMs),
    fecAllowed: spec.frameMs !== 5,
    maxBufferMs: spec.prebufferMs + Math.max(10 * spec.frameMs, 100),
    nackSchedulerMs: 5,
    nack: spec.nack ? Object.freeze({ ...spec.nack }) : null,
  });
}

export const LATENCY_PROFILES: Record<LatencyProfileName, LatencyProfile> = Object.freeze({
  "20-320": makeLatencyProfile("20-320"),
  "20-280": makeLatencyProfile("20-280"),
  "20-240": makeLatencyProfile("20-240"),
  "20-200": makeLatencyProfile("20-200"),
  "10-160": makeLatencyProfile("10-160"),
  "10-140": makeLatencyProfile("10-140"),
  "10-120": makeLatencyProfile("10-120"),
  "10-100": makeLatencyProfile("10-100"),
  "5-70": makeLatencyProfile("5-70"),
  "5-60": makeLatencyProfile("5-60"),
  "5-50": makeLatencyProfile("5-50"),
  "5-40": makeLatencyProfile("5-40"),
});

export const DEFAULT_LATENCY_PROFILE_NAME: LatencyProfileName = "20-280";
export const DEFAULT_LATENCY_PROFILE = LATENCY_PROFILES[DEFAULT_LATENCY_PROFILE_NAME];
export const LATENCY_PROFILE_NAMES = Object.keys(LATENCY_PROFILES) as LatencyProfileName[];

export function isLatencyProfileName(value: unknown): value is LatencyProfileName {
  return typeof value === "string" && Object.hasOwn(LATENCY_PROFILES, value);
}

export function parseLatencyProfileName(value?: string): LatencyProfile {
  if (value === undefined) {
    return DEFAULT_LATENCY_PROFILE;
  }
  if (isLatencyProfileName(value)) {
    return LATENCY_PROFILES[value];
  }
  throw new RangeError(`expected <frameMs>-<nominalMs>, one of ${LATENCY_PROFILE_NAMES.join(", ")}; example 20-280`);
}

export const resolveLatencyProfile = parseLatencyProfileName;

export function opusFrameMs(profile: LatencyProfileName | LatencyProfile): OpusFrameSize {
  if (typeof profile !== "string") {
    return profile.frameMs;
  }
  if (!isLatencyProfileName(profile)) {
    throw new RangeError(`unknown Opus profile: ${profile}`);
  }
  const frameMs = LATENCY_PROFILES[profile].frameMs;
  if (!isOpusFrameSize(frameMs)) {
    throw new RangeError(`invalid Opus frame size in profile: ${profile}`);
  }
  return frameMs;
}
