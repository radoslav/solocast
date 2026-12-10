import { RTT_ATTEMPT_INTERVAL_MS, RTT_SAMPLE_COOLDOWN_MS } from "../shared/constants.ts";

export interface IceRttSamplerOptions {
  /** ICE stats snapshot from the peer connection. */
  readonly getStats: () => Promise<unknown>;
  readonly isClosed: () => boolean;
}

/**
 * §10 RTT source: the smoothed (`currentRoundTripTime`, EWMA 0.75/0.25) RTT of
 * the nominated ICE candidate pair, extracted from `OpusMedia`.
 * - the estimate cools off after `RTT_SAMPLE_COOLDOWN_MS`;
 * - stats are read at most once per `RTT_ATTEMPT_INTERVAL_MS`, concurrent
 *   reads are suppressed, and a rejected read is swallowed;
 * - invalid/absent samples leave the previous estimate untouched.
 */
export class IceRttSampler {
  private estimate: number | undefined;
  private sampledAt = 0;
  private attemptAt = 0;
  private sampling: Promise<void> | undefined;

  constructor(private readonly options: IceRttSamplerOptions) {}

  /** Current smoothed RTT, refreshing when a new sample is due. */
  getRttMs(): number | undefined {
    if (this.options.isClosed()) {
      return undefined;
    }
    const now = performance.now();
    if (this.estimate !== undefined && now - this.sampledAt > RTT_SAMPLE_COOLDOWN_MS) {
      this.estimate = undefined;
    }
    if (!this.sampling && now - this.attemptAt >= RTT_ATTEMPT_INTERVAL_MS) {
      this.attemptAt = now;
      this.sampling = this.readIceRtt()
        .catch(() => undefined)
        .finally(() => {
          this.sampling = undefined;
        });
    }
    return this.estimate;
  }

  private async readIceRtt(): Promise<void> {
    const stats = await this.options.getStats();
    const entries = Array.isArray(stats) ? stats : stats instanceof Map ? [...stats.values()] : [];
    type CandidatePair = { type?: string; nominated?: boolean; currentRoundTripTime?: number };
    const pairs = (entries as CandidatePair[]).filter((entry) => entry.type === "candidate-pair" && Number.isFinite(entry.currentRoundTripTime));
    const pair = pairs.find((entry) => entry.nominated) ?? pairs[0];
    const sample = pair?.currentRoundTripTime;
    if (sample === undefined || !Number.isFinite(sample) || sample < 0) {
      return;
    }
    const sampleMs = sample * 1_000;
    this.estimate = this.estimate === undefined ? sampleMs : this.estimate * 0.75 + sampleMs * 0.25;
    this.sampledAt = performance.now();
  }
}