export const SAMPLE_RATE = 48_000;
export const FRAME_CHANNELS = 2;
export const FRAME_BITS = 16;
export const FRAME_SAMPLES = 960;
export const FRAME_MS = 20;
export const FRAME_BYTES = FRAME_SAMPLES * FRAME_CHANNELS * (FRAME_BITS / 8);
export const BYTES_PER_SAMPLE_FRAME = FRAME_CHANNELS * (FRAME_BITS / 8);
export const PCM_BLOCK_SAMPLES = 4_096;

export type OpusFrameSize = 5 | 10 | 20;
export const OPUS_FRAME_SIZES = [20, 10, 5] as const satisfies readonly OpusFrameSize[];

export function frameSamplesFor(frameMs: OpusFrameSize): number {
  return frameMs * 48;
}

export function frameBytesFor(frameMs: OpusFrameSize): number {
  return frameSamplesFor(frameMs) * BYTES_PER_SAMPLE_FRAME;
}

export function isOpusFrameSize(value: unknown): value is OpusFrameSize {
  return value === 5 || value === 10 || value === 20;
}

export const PCM_FORMAT = {
  sampleRate: SAMPLE_RATE,
  channels: FRAME_CHANNELS,
  bitsPerSample: FRAME_BITS,
} as const;

export const OPUS_BITRATE = 128_000;
export const OPUS_FMTP = `minptime=10;useinbandfec=1;stereo=1;sprop-stereo=1;maxaveragebitrate=${OPUS_BITRATE}`;
export const BROWSER_FMTP = `${OPUS_FMTP};usedtx=0`;

export const FLAC_CHANNEL_LABEL = "solocast.media";
export const FLAC_CHANNEL_PROTOCOL = "solocast.flac.1";
export const FLAC_BLOCK_SAMPLES = PCM_BLOCK_SAMPLES;
export const FLAC_MAX_BLOCK_SAMPLES = FLAC_BLOCK_SAMPLES;
export const FLAC_MAX_MESSAGE_BYTES = 65_536;
export const FLAC_HIGH_WATERMARK_BYTES = 1024 * 1024;
export const FLAC_LOW_WATERMARK_BYTES = 256 * 1024;
export const FLAC_LIVE_CONGESTION_MS = 2_000;

export const DEFAULT_BIND = "0.0.0.0";
export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_PORT = 47_000;
export const DEFAULT_STATUS_PORT = 8080;

/** §12: FLAC playout defaults ("approximately 500 ms and 4 seconds for FLAC"). */
export const FLAC_PREBUFFER_MS = 500;
export const FLAC_MAX_BUFFER_MS = 4_000;

/** Implementation policy for the Opus media path. */
export const PLAYBACK_WRITE_TIMEOUT_MS = 2_000;
export const RTT_SAMPLE_COOLDOWN_MS = 2_000;
export const RTT_ATTEMPT_INTERVAL_MS = 500;
export const EOS_POLL_INTERVAL_MS = 20;

/** Status page UI policy (not part of the protocol). */
export const STATUS_MAX_LINES = 50;
export const CAST_LABEL_MAX = 40;
export const STATUS_TIME_CHARS = 8;
export const VOLUME_DEBOUNCE_MS = 200;

/** Bounded cache of early session frames awaiting a waiter. */
export const CACHED_MESSAGE_LIMIT = 12;

export const CONNECT_TIMEOUT_MS = 10_000;
export const ICE_GATHER_TIMEOUT_MS = 5_000;
export const OFFER_TIMEOUT_MS = 5_000;
export const EOS_WAIT_MS = 200;
export const FINISH_TIMEOUT_MS = 10_000;
export const FLAC_INIT_TIMEOUT_MS = 10_000;
export const REORDER_WINDOW_MS = 60;

export const MAX_MESSAGE_BYTES = 65_536;
export const MAX_ERROR_TEXT = 200;
export const MAX_VOLUME = 150;
export const MAX_SEQ = 65_535;
export const MAX_TIMESTAMP = 0xffff_ffff;
