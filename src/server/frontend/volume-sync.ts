import { VOLUME_DEBOUNCE_MS } from "../../shared/constants.ts";
import { isVolumeLevel, isVolumeRevision as isRevision, isVolumeSeq as isSeq } from "../../shared/message-parser.ts";

export interface VolumeSyncOptions {
  /** Live "is the slider disabled" predicate (reads the element, not a snapshot). */
  readonly isDisabled: () => boolean;
  /** Hand a command to the signaling transport. */
  readonly sendVolume: (level: number, seq: number) => void;
  /** Apply a remote-applied level to the UI. */
  readonly onChange: (level: number) => void;
}

/**
 * §4.8 client volume state machine, extracted from the page:
 * - a revision high-water mark (frames at or below it are ignored);
 * - the latest local `seq` awaiting ACK (an older ACK never moves the UI);
 * - one retained remote state applied only if it outranks the ACK;
 * - a newer local intent supersedes older pending remote state;
 * - the debounce timer only ever flushes *local* edits — remote frames never
 *   trigger a send and `pendingRemote` is never flushed on a timer.
 * Sequence and revision tracking reset on reconnect (`reset()`).
 */
export class VolumeSync {
  private readonly options: VolumeSyncOptions;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private lastRevision = -1;
  private nextSeq = 1;
  private lastSentSeq = 0;
  private pendingLocal: { level: number; seq: number } | undefined;
  private pendingRemote: { level: number; revision: number } | undefined;

  constructor(options: VolumeSyncOptions) {
    this.options = options;
  }

  /** §4.8: sequence and revision tracking reset on reconnect. */
  reset(): void {
    this.clearTimer();
    this.lastRevision = -1;
    this.nextSeq = 1;
    this.lastSentSeq = 0;
    this.pendingLocal = undefined;
    this.pendingRemote = undefined;
  }

  /** Apply a validated snapshot/volume frame. Silent on anything stale or malformed. */
  handleRemote(message: { level?: unknown; revision?: unknown; ack?: unknown }): void {
    if (!isVolumeLevel(message.level) || !isRevision(message.revision)) {
      return;
    }
    if (message.ack !== undefined && !isSeq(message.ack)) {
      return;
    }
    const { level, revision, ack } = message;
    const newer = revision > this.lastRevision;
    if (newer) {
      this.lastRevision = revision;
    }
    if (ack !== undefined) {
      if (!this.pendingLocal || ack !== this.pendingLocal.seq) {
        return;
      }
      this.pendingLocal = undefined;
      this.clearTimer();
      const remote = this.pendingRemote;
      this.pendingRemote = undefined;
      if (remote && remote.revision > revision) {
        this.options.onChange(remote.level);
      } else if (newer) {
        this.options.onChange(level);
      }
      return;
    }
    if (!newer) {
      return;
    }
    if (this.pendingLocal) {
      this.pendingRemote = { level, revision };
      return;
    }
    this.pendingRemote = undefined;
    this.options.onChange(level);
  }

  /** Record a new local edit: assign a strictly increasing seq and debounce. */
  enqueue(level: number): void {
    if (!isVolumeLevel(level)) {
      return;
    }
    this.pendingLocal = { level, seq: this.nextSeq };
    this.nextSeq += 1;
    this.pendingRemote = undefined;
    this.clearTimer();
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.send();
    }, VOLUME_DEBOUNCE_MS);
  }

  /** Flush any pending local edit immediately (slider `change` or timer). */
  flush(): void {
    this.clearTimer();
    this.send();
  }

  private clearTimer(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  private send(): void {
    const pending = this.pendingLocal;
    if (this.options.isDisabled() || !pending || pending.seq <= this.lastSentSeq || !isVolumeLevel(pending.level)) {
      return;
    }
    this.options.sendVolume(pending.level, pending.seq);
    this.lastSentSeq = pending.seq;
  }
}