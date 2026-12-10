export interface PcmBlock {
  readonly sampleIndex: number;
  readonly sampleCount: number;
  readonly pcm: Uint8Array;
  readonly discontinuity?: boolean;
}
