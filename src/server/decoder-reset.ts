import type { OpusCodec } from "../shared/opus.ts";

export interface EarlyPacket {
  seq: number;
  timestamp: number;
  payload: Buffer;
}

export interface DecoderResetOptions {
  /** Fresh codec instance for each reset attempt. */
  readonly createCodec: () => Promise<OpusCodec>;
  /** Install the fresh codec and delete the one it replaces. */
  readonly swapCodec: (codec: OpusCodec) => void;
  /** Redeliver a queued packet through the media receive path. */
  readonly deliver: (item: EarlyPacket) => void;
  /** Bounded queue capacity, expressed in frames of the profile. */
  readonly queueLimit: () => number;
  readonly isClosed: () => boolean;
  readonly isAccepting: () => boolean;
  /** Queue overflow: the oldest packet is dropped. */
  readonly onOverflow: () => void;
  /** Reset failure: stop accepting and report through the media session. */
  readonly onFailure: (err: unknown) => void;
}

/**
 * §6.1 decoder reset loop, extracted from `OpusMedia`:
 * - `request()` bumps the version and starts the (single) reset loop;
 * - the loop recreates the codec, skipping superseded versions, until the
 *   latest requested version has been installed;
 * - while a reset is in flight (`busy`), incoming packets queue here instead
 *   of reaching the decoder, and are delivered after the swap;
 * - a failure clears the queue and stops the session's accepting path;
 * - a loop that finished below the current version restarts itself while the
 *   session is still open and accepting.
 */
export class DecoderResetController {
  private pending: Promise<void> | undefined;
  private version = 0;
  private readonly packets: EarlyPacket[] = [];
  private closed = false;

  constructor(private readonly options: DecoderResetOptions) {}

  /** True while a reset cycle is in flight — packets must queue. */
  get busy(): boolean {
    return this.pending !== undefined;
  }

  /** §6.1: a new SSRC discards any packets queued for the previous decoder. */
  clear(): void {
    this.packets.length = 0;
  }

  /** Queue a packet for redelivery after the codec swap (bounded). */
  queuePacket(item: EarlyPacket): void {
    const limit = this.options.queueLimit();
    if (this.packets.length >= limit) {
      this.packets.shift();
      this.options.onOverflow();
    }
    this.packets.push(item);
  }

  /** Deliver queued packets after the codec swap. */
  flush(): void {
    for (const item of this.packets.splice(0)) {
      this.options.deliver(item);
    }
  }

  /** Bump the requested version and (re)start the reset loop. */
  request(): void {
    this.version += 1;
    this.start();
  }

  /** Wait while a reset cycle is in flight, re-checking on every completion. */
  async wait(): Promise<void> {
    while (this.pending && !this.closed) {
      await this.pending;
    }
  }

  /** Idempotent: the loop stops and queued packets are dropped. */
  close(): void {
    this.closed = true;
    this.packets.length = 0;
  }

  private start(): void {
    if (this.pending) {
      return;
    }
    let completedVersion = 0;
    const reset = (async () => {
      try {
        while (completedVersion !== this.version && !this.closed) {
          const version = this.version;
          const codec = await this.options.createCodec();
          if (this.closed) {
            codec.delete();
            return;
          }
          if (version !== this.version) {
            codec.delete();
            continue;
          }
          this.options.swapCodec(codec);
          completedVersion = version;
          this.flush();
        }
      } catch (err) {
        this.packets.length = 0;
        this.options.onFailure(err);
      }
    })();
    this.pending = reset;
    void reset.finally(() => {
      this.pending = undefined;
      if (completedVersion !== this.version && !this.closed && this.options.isAccepting()) {
        this.start();
      }
    }).catch(() => undefined);
  }
}