import { FLAC_MAX_BLOCK_SAMPLES, FLAC_MAX_MESSAGE_BYTES } from "./constants.ts";

export const FLAC_MAGIC = "SCF1";
export const FLAC_HEADER_BYTES = 24;
export const FLAC_MAX_PAYLOAD_BYTES = FLAC_MAX_MESSAGE_BYTES - FLAC_HEADER_BYTES;
export const FLAC_MAX_SAMPLE_INDEX = 0xffff_ffff_ffff_ffffn;

export { FLAC_MAX_BLOCK_SAMPLES, FLAC_MAX_MESSAGE_BYTES };

export const FLAC_TYPE_INIT = 1;
export const FLAC_TYPE_AUDIO = 2;
export const FLAC_TYPE_END = 3;

const MAGIC_BYTES = new Uint8Array([0x53, 0x43, 0x46, 0x31]);
const MAX_UINT32 = 0xffff_ffff;
const MAX_SAFE_SAMPLE_INDEX = BigInt(Number.MAX_SAFE_INTEGER);
const TYPE_BY_NAME = {
  init: FLAC_TYPE_INIT,
  audio: FLAC_TYPE_AUDIO,
  end: FLAC_TYPE_END,
} as const;

export type FlacFrameType = "init" | "audio" | "end";

export type FlacFrame =
  | { type: "init"; sampleIndex: bigint; sampleCount: number; payload: Uint8Array }
  | { type: "audio"; sampleIndex: bigint; sampleCount: number; payload: Uint8Array }
  | { type: "end"; sampleIndex: bigint; sampleCount: number; payload: Uint8Array };

/** Validate fields and sizes that do not require stream-level sequencing state. */
export function validateFlacFrame(frame: FlacFrame): void {
  if (
    typeof frame.sampleIndex !== "bigint" ||
    frame.sampleIndex < 0n ||
    frame.sampleIndex > FLAC_MAX_SAMPLE_INDEX
  ) {
    throw new Error("invalid FLAC sampleIndex");
  }
  if (
    !Number.isInteger(frame.sampleCount) ||
    frame.sampleCount < 0 ||
    frame.sampleCount > MAX_UINT32
  ) {
    throw new Error("invalid FLAC sampleCount");
  }
  if (!(frame.payload instanceof Uint8Array)) {
    throw new Error("invalid FLAC payload");
  }

  const payloadLength = frame.payload.byteLength;
  if (FLAC_HEADER_BYTES + payloadLength > FLAC_MAX_MESSAGE_BYTES) {
    throw new Error("FLAC message too large");
  }

  switch (frame.type) {
    case "init":
      if (frame.sampleIndex !== 0n || frame.sampleCount !== 0 || payloadLength === 0) {
        throw new Error("invalid FLAC init frame");
      }
      return;
    case "audio":
      if (
        frame.sampleCount < 1 ||
        frame.sampleCount > FLAC_MAX_BLOCK_SAMPLES ||
        payloadLength === 0
      ) {
        throw new Error("invalid FLAC audio frame");
      }
      return;
    case "end":
      if (frame.sampleCount !== 0 || payloadLength !== 0) {
        throw new Error("invalid FLAC end frame");
      }
      return;
    default:
      throw new Error("invalid FLAC frame type");
  }
}

export function encodeFlacFrame(frame: FlacFrame): Uint8Array {
  validateFlacFrame(frame);

  const payloadLength = frame.payload.byteLength;
  const bytes = new Uint8Array(FLAC_HEADER_BYTES + payloadLength);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  bytes.set(MAGIC_BYTES, 0);
  view.setUint8(4, TYPE_BY_NAME[frame.type]);
  view.setUint8(5, 0);
  view.setUint16(6, 0, true);
  view.setBigUint64(8, frame.sampleIndex, true);
  view.setUint32(16, frame.sampleCount, true);
  view.setUint32(20, payloadLength, true);
  bytes.set(frame.payload, FLAC_HEADER_BYTES);
  return bytes;
}

export function decodeFlacFrame(bytes: Uint8Array): FlacFrame {
  if (!(bytes instanceof Uint8Array)) {
    throw new TypeError("FLAC message must be a Uint8Array");
  }
  if (bytes.byteLength < FLAC_HEADER_BYTES) {
    throw new Error("invalid FLAC message length");
  }
  if (bytes.byteLength > FLAC_MAX_MESSAGE_BYTES) {
    throw new Error("FLAC message too large");
  }

  for (let index = 0; index < MAGIC_BYTES.length; index++) {
    if (bytes[index] !== MAGIC_BYTES[index]) {
      throw new Error("invalid FLAC magic/version");
    }
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint8(5) !== 0) {
    throw new Error("invalid FLAC flags");
  }
  if (view.getUint16(6, true) !== 0) {
    throw new Error("invalid FLAC reserved field");
  }

  const type = decodeFrameType(view.getUint8(4));
  const sampleIndex = view.getBigUint64(8, true);
  const sampleCount = view.getUint32(16, true);
  const payloadLength = view.getUint32(20, true);
  if (bytes.byteLength !== FLAC_HEADER_BYTES + payloadLength) {
    throw new Error("invalid FLAC message length");
  }

  const payload = new Uint8Array(payloadLength);
  payload.set(bytes.subarray(FLAC_HEADER_BYTES));
  const frame: FlacFrame = { type, sampleIndex, sampleCount, payload };
  validateFlacFrame(frame);
  return frame;
}

/** Convert only exact, non-negative Number values to the wire uint64 domain. */
export function sampleIndexFromNumber(value: number): bigint {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError("sampleIndex must be a non-negative safe integer");
  }
  return BigInt(value);
}

/** Convert a wire uint64 to Number only when doing so is lossless. */
export function sampleIndexToNumber(sampleIndex: bigint): number {
  if (
    typeof sampleIndex !== "bigint" ||
    sampleIndex < 0n ||
    sampleIndex > FLAC_MAX_SAMPLE_INDEX
  ) {
    throw new RangeError("invalid sampleIndex");
  }
  if (sampleIndex > MAX_SAFE_SAMPLE_INDEX) {
    throw new RangeError("sampleIndex exceeds Number.MAX_SAFE_INTEGER");
  }
  return Number(sampleIndex);
}

function decodeFrameType(type: number): FlacFrameType {
  switch (type) {
    case FLAC_TYPE_INIT:
      return "init";
    case FLAC_TYPE_AUDIO:
      return "audio";
    case FLAC_TYPE_END:
      return "end";
    default:
      throw new Error("invalid FLAC frame type");
  }
}
