export const DEFAULT_LATENCY_EVENT_CAPACITY = 256;
export const LATENCY_DETAIL_MAX_LENGTH = 128;

export const LATENCY_EVENT_NAMES = Object.freeze([
  "capture.read",
  "encode",
  "rtp.send",
  "rtp.receive",
  "rtp.gap",
  "reorder.release",
  "decode",
  "decode.fec",
  "decode.plc",
  "enqueue",
  "playback.write",
  "playback.drain",
  "nack.request",
  "nack.recovery",
  "rebuffer",
  "resync",
  "drop",
] as const);

export type LatencyEventName = (typeof LATENCY_EVENT_NAMES)[number];

export interface LatencyEventFields {
  readonly ssrc?: number;
  readonly seq?: number;
  readonly sampleIndex?: number;
  readonly queueMs?: number;
  readonly deadline?: number;
  readonly rate?: number;
  readonly detail?: string;
  readonly value?: number;
}

export interface LatencyEvent extends LatencyEventFields {
  readonly event: LatencyEventName;
  /** Monotonic milliseconds from performance.now(). */
  readonly timestamp: number;
}

export interface LatencyTelemetryOptions {
  /** Disabled by default so an unconfigured media path only takes the early return in mark(). */
  readonly enabled?: boolean;
  readonly capacity?: number;
  /** Intended for controlled tests; production uses performance.now(). */
  readonly now?: () => number;
}

type NumericField = "ssrc" | "seq" | "sampleIndex" | "queueMs" | "deadline" | "rate" | "value";
type EventRecord = {
  event: LatencyEventName;
  timestamp: number;
  detail?: string;
} & {
  [K in NumericField]?: number;
};

const NUMERIC_FIELDS: readonly NumericField[] = ["ssrc", "seq", "sampleIndex", "queueMs", "deadline", "rate", "value"];
const EVENT_NAMES: ReadonlySet<string> = new Set(LATENCY_EVENT_NAMES);
const NO_FIELDS: LatencyEventFields = Object.freeze({});

function performanceNow(): number {
  return performance.now();
}

function finiteTimestamp(value: number): number {
  return Number.isFinite(value) ? value : 0;
}

/** A bounded, allocation-free-while-disabled ring of media latency events. */
export class LatencyTelemetry {
  private readonly isEnabled: boolean;
  private readonly capacity: number;
  private readonly now: () => number;
  private readonly events: Array<LatencyEvent | undefined>;
  private nextIndex = 0;
  private size = 0;
  private droppedEvents = 0;

  constructor(options: LatencyTelemetryOptions = {}) {
    const capacity = options.capacity ?? DEFAULT_LATENCY_EVENT_CAPACITY;
    if (!Number.isInteger(capacity) || capacity < 1) {
      throw new RangeError("Latency telemetry capacity must be a positive integer");
    }
    this.isEnabled = options.enabled ?? false;
    this.capacity = capacity;
    this.now = options.now ?? performanceNow;
    this.events = new Array<LatencyEvent | undefined>(capacity);
  }

  get enabled(): boolean {
    return this.isEnabled;
  }

  get droppedEventCount(): number {
    return this.droppedEvents;
  }

  mark(event: LatencyEventName, fields?: LatencyEventFields): void {
    if (!this.isEnabled) {
      return;
    }
    if (!EVENT_NAMES.has(event)) {
      return;
    }

    const source = fields ?? NO_FIELDS;
    const record: EventRecord = {
      event,
      timestamp: finiteTimestamp(this.now()),
    };
    for (const field of NUMERIC_FIELDS) {
      const value = source[field];
      if (typeof value === "number" && Number.isFinite(value)) {
        record[field] = value;
      }
    }
    if (typeof source.detail === "string") {
      record.detail = source.detail.slice(0, LATENCY_DETAIL_MAX_LENGTH);
    }

    if (this.size < this.capacity) {
      this.size += 1;
    } else {
      this.droppedEvents += 1;
    }
    this.events[this.nextIndex] = record;
    this.nextIndex = (this.nextIndex + 1) % this.capacity;
  }

  /** Returns copies in insertion order, from the oldest retained event to the newest. */
  snapshot(): LatencyEvent[] {
    const result: LatencyEvent[] = [];
    const oldestIndex = (this.nextIndex - this.size + this.capacity) % this.capacity;
    for (let offset = 0; offset < this.size; offset += 1) {
      const event = this.events[(oldestIndex + offset) % this.capacity];
      if (event !== undefined) {
        result.push({ ...event });
      }
    }
    return result;
  }

  clear(): void {
    this.events.fill(undefined);
    this.nextIndex = 0;
    this.size = 0;
    this.droppedEvents = 0;
  }
}
