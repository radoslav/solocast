export type RtpSample = {
  sampleIndex: number;
  discontinuity: boolean;
};

export class RtpSampleClock {
  private previousTimestamp: number | undefined;
  private unwrappedTimestamp = 0;
  private streamEndSample = 0;
  private nextDiscontinuity = false;

  sample(timestamp: number, sampleCount: number): RtpSample {
    const sampleIndex = this.unwrap(timestamp);
    const blockDiscontinuity = this.nextDiscontinuity;
    this.streamEndSample = Math.max(this.streamEndSample, sampleIndex + sampleCount);
    this.nextDiscontinuity = false;
    return { sampleIndex, discontinuity: blockDiscontinuity };
  }

  resync(timestamp: number): void {
    this.nextDiscontinuity = true;
    this.previousTimestamp = timestamp >>> 0;
    this.unwrappedTimestamp = this.streamEndSample;
  }

  reset(): void {
    this.previousTimestamp = undefined;
    this.unwrappedTimestamp = 0;
    this.streamEndSample = 0;
    this.nextDiscontinuity = false;
  }

  private unwrap(timestamp: number): number {
    if (this.previousTimestamp === undefined) {
      this.previousTimestamp = timestamp >>> 0;
      this.unwrappedTimestamp = 0;
      return 0;
    }
    let delta = (timestamp - this.previousTimestamp) >>> 0;
    if (delta >= 0x8000_0000) {
      delta -= 0x1_0000_0000;
    }
    this.unwrappedTimestamp += delta;
    this.previousTimestamp = timestamp >>> 0;
    return this.unwrappedTimestamp;
  }
}

export function createRtpSampleClock(): RtpSampleClock {
  return new RtpSampleClock();
}
