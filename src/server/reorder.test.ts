import { describe, expect, test } from "vitest";
import { MAX_REORDER_PACKETS, ReorderBuffer, type ReorderEvent } from "./reorder.ts";

const STEP = 960;
const START_SEQ = 100;
const START_TIMESTAMP = 5_000;

function payload(seq: number): Buffer {
  return Buffer.from([seq & 0xff, (seq >>> 8) & 0xff]);
}

function media(seq: number, timestamp: number): ReorderEvent {
  return { kind: "media", seq, timestamp, payload: payload(seq) };
}

function loss(seq: number, timestamp: number, nextPayload?: Buffer): ReorderEvent {
  return {
    kind: "loss",
    seq,
    timestamp,
    ...(nextPayload === undefined ? {} : { nextPayload }),
  };
}

function started(startSeq = START_SEQ, startTimestamp = START_TIMESTAMP) {
  const now = { t: 0 };
  const buffer = new ReorderBuffer(() => now.t);
  expect(buffer.push(startSeq, startTimestamp, payload(startSeq))).toEqual([]);
  expect(buffer.tick(59)).toEqual([]);
  now.t = 60;
  expect(buffer.tick()).toEqual([media(startSeq, startTimestamp)]);
  return { buffer, now };
}

function expectedLosses(startSeq: number, startTimestamp: number, count: number): ReorderEvent[] {
  return Array.from({ length: count }, (_, index) =>
    loss((startSeq + index) & 0xffff, (startTimestamp + index * STEP) >>> 0),
  );
}

describe("ReorderBuffer", () => {
  test("holds a bounded startup window and accepts earlier startup packets", () => {
    const now = { t: 0 };
    const buffer = new ReorderBuffer(() => now.t);

    expect(buffer.push(101, STEP, payload(101))).toEqual([]);
    expect(buffer.push(103, 3 * STEP, payload(103))).toEqual([]);
    expect(buffer.push(100, 0, payload(100))).toEqual([]);
    expect(buffer.push(102, 2 * STEP, payload(102))).toEqual([]);
    expect(buffer.missing()).toBeNull();
    expect(buffer.tick(59)).toEqual([]);
    now.t = 60;
    expect(buffer.tick()).toEqual([
      media(100, 0),
      media(101, STEP),
      media(102, 2 * STEP),
      media(103, 3 * STEP),
    ]);
    expect(buffer.missing()).toBeNull();

    expect(buffer.push(99, -STEP, payload(99))).toEqual([]);
  });

  test("uses a configured startup and loss window", () => {
    const now = { t: 0 };
    const buffer = new ReorderBuffer(() => now.t, 40);
    expect(buffer.push(100, 0, payload(100))).toEqual([]);
    expect(buffer.push(102, 2 * STEP, payload(102))).toEqual([]);
    expect(buffer.tick(39)).toEqual([]);
    now.t = 40;
    expect(buffer.tick()).toEqual([media(100, 0)]);
    expect(buffer.tick(79)).toEqual([]);
    expect(buffer.tick(80)).toEqual([loss(101, STEP, payload(102)), media(102, 2 * STEP)]);
  });

  test("accepts a reordered packet just before a short-window loss deadline", () => {
    const now = { t: 0 };
    const buffer = new ReorderBuffer(() => now.t, 20);
    expect(buffer.push(100, 0, payload(100))).toEqual([]);
    expect(buffer.tick(19)).toEqual([]);
    now.t = 20;
    expect(buffer.tick()).toEqual([media(100, 0)]);

    expect(buffer.push(102, 2 * STEP, payload(102))).toEqual([]);
    expect(buffer.tick(39, 40)).toEqual([]);
    now.t = 39;
    expect(buffer.push(101, STEP, payload(101))).toEqual([
      media(101, STEP),
      media(102, 2 * STEP),
    ]);
    expect(buffer.tick(40, 40)).toEqual([]);
    expect(buffer.missing()).toBeNull();
  });

  test("flush releases the startup reorder window in sequence order", () => {
    const buffer = new ReorderBuffer(() => 0);
    buffer.push(1, STEP, payload(1));
    buffer.push(0, 0, payload(0));
    expect(buffer.flush()).toEqual([media(0, 0), media(1, STEP)]);
  });

  test("drops a late packet after the startup reorder window", () => {
    const { buffer, now } = started(0, 0);
    expect(buffer.push(1, STEP, payload(1))).toEqual([media(1, STEP)]);
    expect(buffer.push(0, 0, payload(0))).toEqual([]);
    expect(now.t).toBe(60);
  });

  test("accepts a delayed packet before its playout deadline without loss", () => {
    const { buffer, now } = started(0, 0);
    expect(buffer.push(2, 2 * STEP, payload(2))).toEqual([]);
    expect(buffer.tick(500, 600)).toEqual([]);

    now.t = 550;
    expect(buffer.push(1, STEP, payload(1))).toEqual([media(1, STEP), media(2, 2 * STEP)]);
    expect(buffer.tick(600, 600)).toEqual([]);
    expect(buffer.missing()).toBeNull();
  });

  test("uses the fallback deadline before playout starts", () => {
    const { buffer } = started();
    const futureSeq = START_SEQ + 2;
    const futureTimestamp = START_TIMESTAMP + 2 * STEP;
    buffer.push(futureSeq, futureTimestamp, payload(futureSeq));

    expect(buffer.tick(5_000)).toEqual([
      loss(START_SEQ + 1, START_TIMESTAMP + STEP, payload(futureSeq)),
      media(futureSeq, futureTimestamp),
    ]);
    expect(buffer.tick(5_000, 5_001)).toEqual([]);
    expect(buffer.missing()).toBeNull();
  });

  test("nextPayload does not consume the next packet or allow duplicates", () => {
    const { buffer, now } = started(0, 0);
    expect(buffer.push(2, 2 * STEP, payload(2))).toEqual([]);
    expect(buffer.push(2, 2 * STEP, payload(2))).toEqual([]);

    expect(buffer.tick(200, 200)).toEqual([
      loss(1, STEP, payload(2)),
      media(2, 2 * STEP),
    ]);
    expect(buffer.missing()).toBeNull();

    now.t = 220;
    expect(buffer.push(1, STEP, payload(1))).toEqual([]);
    expect(buffer.push(2, 2 * STEP, payload(2))).toEqual([]);
    expect(buffer.tick(220, 220)).toEqual([]);
    expect(buffer.flush()).toEqual([]);
  });

  for (const burst of [2, 3]) {
    test(`a burst of ${burst} losses is emitted one per frame deadline`, () => {
      const { buffer } = started();
      const futureSeq = START_SEQ + burst + 1;
      const futureTimestamp = START_TIMESTAMP + (burst + 1) * STEP;
      buffer.push(futureSeq, futureTimestamp, payload(futureSeq));
      expect(buffer.tick(199, 200)).toEqual([]);

      for (let index = 0; index < burst; index++) {
        const at = 200 + index * 20;
        const seq = START_SEQ + 1 + index;
        const timestamp = START_TIMESTAMP + (index + 1) * STEP;
        const remaining = burst - index;
        expect(buffer.tick(at, at)).toEqual([
          loss(seq, timestamp, remaining === 1 ? payload(futureSeq) : undefined),
          ...(remaining === 1 ? [media(futureSeq, futureTimestamp)] : []),
        ]);
      }
      expect(buffer.tick(200 + burst * 20, 200 + burst * 20)).toEqual([]);
      expect(buffer.flush()).toEqual([]);
    });
  }

  test("a reordered media burst drains contiguously without losses or duplicates", () => {
    const { buffer, now } = started(0, 0);
    expect(buffer.push(3, 3 * STEP, payload(3))).toEqual([]);
    expect(buffer.push(2, 2 * STEP, payload(2))).toEqual([]);
    expect(buffer.push(1, STEP, payload(1))).toEqual([
      media(1, STEP),
      media(2, 2 * STEP),
      media(3, 3 * STEP),
    ]);
    expect(buffer.tick(1_000, 1_000)).toEqual([]);

    now.t = 1_000;
    expect(buffer.push(2, 2 * STEP, payload(2))).toEqual([]);
    expect(buffer.flush()).toEqual([]);
  });

  for (const lossCount of [1, 2, 9, 10]) {
    test(`flush preserves ${lossCount} forced per-packet losses`, () => {
      const { buffer } = started();
      const futureSeq = START_SEQ + lossCount + 1;
      const futureTimestamp = START_TIMESTAMP + (lossCount + 1) * STEP;
      expect(buffer.push(futureSeq, futureTimestamp, payload(futureSeq))).toEqual([]);

      const losses = expectedLosses(START_SEQ + 1, START_TIMESTAMP + STEP, lossCount);
      losses[lossCount - 1] = loss(
        START_SEQ + lossCount,
        START_TIMESTAMP + lossCount * STEP,
        payload(futureSeq),
      );
      expect(buffer.flush()).toEqual([...losses, media(futureSeq, futureTimestamp)]);
      expect(buffer.flush()).toEqual([]);
    });
  }

  test("seq 100 to 110 yields nine forced losses followed by media", () => {
    const { buffer } = started(100, 42_000);
    const timestamp = 42_000 + 10 * STEP;
    buffer.push(110, timestamp, payload(110));
    expect(buffer.flush()).toEqual([
      ...expectedLosses(101, 42_000 + STEP, 8),
      loss(109, 42_000 + 9 * STEP, payload(110)),
      media(110, timestamp),
    ]);
  });

  test("forced flush gives nextPayload only to the last loss in a complete N,N+3 gap", () => {
    const { buffer } = started(100, 42_000);
    const timestamp = 42_000 + 3 * STEP;
    buffer.push(103, timestamp, payload(103));

    expect(buffer.flush()).toEqual([
      loss(101, 42_000 + STEP),
      loss(102, 42_000 + 2 * STEP, payload(103)),
      media(103, timestamp),
    ]);
  });

  test("a truncated forced long gap gives nextPayload to no loss", () => {
    const { buffer } = started(100, 42_000);
    const timestamp = 42_000 + 12 * STEP;
    buffer.push(112, timestamp, payload(112));

    const events = buffer.flush();
    const losses = events.filter((event) => event.kind === "loss");
    expect(losses).toHaveLength(10);
    expect(losses.every((event) => !("nextPayload" in event))).toBe(true);
    expect(events.slice(10)).toEqual([
      { kind: "resync", seq: 112, timestamp, reason: "long-gap" },
      media(112, timestamp),
    ]);
  });

  test("a long live gap emits one loss per deadline without resync", () => {
    const { buffer } = started(0, 0);
    const futureSeq = 31;
    const futureTimestamp = futureSeq * STEP;
    buffer.push(futureSeq, futureTimestamp, payload(futureSeq));

    expect(buffer.tick(5_000, 5_001)).toEqual([]);
    expect(buffer.tick(5_001, 5_001)).toEqual([loss(1, STEP)]);
    expect(buffer.tick(5_020, 5_020)).toEqual([loss(2, 2 * STEP)]);
    expect(buffer.tick(5_040, 5_040)).toEqual([loss(3, 3 * STEP)]);
  });

  test("flush preserves ten losses plus resync for a long gap", () => {
    const { buffer } = started();
    const missing = 20;
    const futureSeq = START_SEQ + missing + 1;
    const futureTimestamp = START_TIMESTAMP + (missing + 1) * STEP;
    expect(buffer.push(futureSeq, futureTimestamp, payload(futureSeq))).toEqual([]);

    expect(buffer.flush()).toEqual([
      ...expectedLosses(START_SEQ + 1, START_TIMESTAMP + STEP, 10),
      { kind: "resync", seq: futureSeq, timestamp: futureTimestamp, reason: "long-gap" },
      media(futureSeq, futureTimestamp),
    ]);
  });

  test("a large valid forced gap remains bounded and cannot repeatedly emit losses", () => {
    const { buffer } = started(0, 0);
    const futureSeq = 30_001;
    const futureTimestamp = futureSeq * STEP;
    buffer.push(futureSeq, futureTimestamp, payload(futureSeq));

    const events = buffer.flush();
    expect(events).toHaveLength(12);
    expect(events.slice(0, 10).every((event) => event.kind === "loss")).toBe(true);
    expect(events[10]).toEqual({
      kind: "resync",
      seq: futureSeq,
      timestamp: futureTimestamp,
      reason: "long-gap",
    });
    expect(events[11]).toEqual(media(futureSeq, futureTimestamp));
    expect(buffer.flush()).toEqual([]);
    expect(buffer.tick(10_000, 10_000)).toEqual([]);
  });

  test("sequence and timestamp wrap across consecutive deadline losses", () => {
    const startSeq = 65_534;
    const startTimestamp = 0xfffffff0;
    const { buffer } = started(startSeq, startTimestamp);
    const futureSeq = 2;
    const futureTimestamp = (startTimestamp + 4 * STEP) >>> 0;
    buffer.push(futureSeq, futureTimestamp, payload(futureSeq));

    expect(buffer.tick(200, 200)).toEqual([loss(65_535, (startTimestamp + STEP) >>> 0)]);
    expect(buffer.tick(220, 220)).toEqual([loss(0, (startTimestamp + 2 * STEP) >>> 0)]);
    expect(buffer.tick(240, 240)).toEqual([
      loss(1, (startTimestamp + 3 * STEP) >>> 0, payload(futureSeq)),
      media(futureSeq, futureTimestamp),
    ]);
  });

  test("sequence and timestamp wrap inside a forced multi-packet gap", () => {
    const startSeq = 65_534;
    const startTimestamp = 0xfffffff0;
    const { buffer } = started(startSeq, startTimestamp);
    const futureSeq = 2;
    const futureTimestamp = (startTimestamp + 4 * STEP) >>> 0;
    buffer.push(futureSeq, futureTimestamp, payload(futureSeq));

    expect(buffer.flush()).toEqual([
      loss(65_535, (startTimestamp + STEP) >>> 0),
      loss(0, (startTimestamp + 2 * STEP) >>> 0),
      loss(1, (startTimestamp + 3 * STEP) >>> 0, payload(futureSeq)),
      media(futureSeq, futureTimestamp),
    ]);
  });

  test("a gap timestamp mismatch waits for deadline then resyncs without losses", () => {
    const { buffer } = started();
    const futureSeq = START_SEQ + 3;
    const futureTimestamp = START_TIMESTAMP + 3 * STEP + 1;
    buffer.push(futureSeq, futureTimestamp, payload(futureSeq));

    expect(buffer.tick(1_000, 1_001)).toEqual([]);
    expect(buffer.tick(1_001, 1_001)).toEqual([
      {
        kind: "resync",
        seq: futureSeq,
        timestamp: futureTimestamp,
        reason: "timestamp-discontinuity",
      },
      media(futureSeq, futureTimestamp),
    ]);
  });

  test("a forced gap timestamp mismatch resyncs without guessing losses", () => {
    const { buffer } = started();
    const futureSeq = START_SEQ + 3;
    const futureTimestamp = START_TIMESTAMP + 3 * STEP + 1;
    buffer.push(futureSeq, futureTimestamp, payload(futureSeq));

    expect(buffer.flush()).toEqual([
      {
        kind: "resync",
        seq: futureSeq,
        timestamp: futureTimestamp,
        reason: "timestamp-discontinuity",
      },
      media(futureSeq, futureTimestamp),
    ]);
  });

  test("a contiguous timestamp mismatch resyncs before the media packet", () => {
    const { buffer } = started(0, 0);
    expect(buffer.push(1, 2_000, payload(1))).toEqual([
      { kind: "resync", seq: 1, timestamp: 2_000, reason: "timestamp-discontinuity" },
      media(1, 2_000),
    ]);
    expect(buffer.push(2, 2_000 + STEP, payload(2))).toEqual([media(2, 2_000 + STEP)]);
  });

  test("a timestamp jump of at least half the range is an explicit resync", () => {
    const { buffer } = started(0, 0);
    const timestamp = STEP + 0x80000000;
    expect(buffer.push(1, timestamp, payload(1))).toEqual([
      { kind: "resync", seq: 1, timestamp, reason: "timestamp-jump" },
      media(1, timestamp),
    ]);
  });

  for (const futureSeq of [0x8001, 40_000]) {
    for (const mode of ["deadline", "flush"] as const) {
      test(`sequence jump ${futureSeq} resyncs without loss generation during ${mode}`, () => {
        const { buffer } = started(0, 0);
        const futureTimestamp = futureSeq * STEP;
        buffer.push(futureSeq, futureTimestamp, payload(futureSeq));
        const expected = [
          { kind: "resync", seq: futureSeq, timestamp: futureTimestamp, reason: "sequence-jump" },
          media(futureSeq, futureTimestamp),
        ];

        if (mode === "flush") {
          expect(buffer.flush()).toEqual(expected);
        } else {
          expect(buffer.tick(1_000, 1_001)).toEqual([]);
          expect(buffer.tick(1_001, 1_001)).toEqual(expected);
        }
      });
    }
  }

  test("missing reports a stable capped exclusive NACK range", () => {
    const { buffer } = started(100, 0);
    buffer.push(150, 150 * STEP, payload(150));

    expect(buffer.missing()).toEqual({ nextSeq: 101, oldestSeq: 133 });
    expect(buffer.missing(2)).toEqual({ nextSeq: 101, oldestSeq: 103 });
    expect(buffer.missing(1)).toEqual({ nextSeq: 101, oldestSeq: 102 });
    expect(buffer.missing(0)).toBeNull();
    expect(buffer.tick(1_000, 1_001)).toEqual([]);
    expect(buffer.missing()).toEqual({ nextSeq: 101, oldestSeq: 133 });
  });

  test("missing waits for startup and finds the first gap without draining it", () => {
    const now = { t: 0 };
    const buffer = new ReorderBuffer(() => now.t);
    buffer.push(100, 0, payload(100));
    buffer.push(102, 2 * STEP, payload(102));
    expect(buffer.missing()).toBeNull();
    expect(buffer.tick(59)).toEqual([]);

    now.t = 60;
    expect(buffer.missing()).toEqual({ nextSeq: 101, oldestSeq: 102 });
    expect(buffer.tick()).toEqual([media(100, 0)]);
    expect(buffer.missing()).toEqual({ nextSeq: 101, oldestSeq: 102 });
    expect(buffer.tick(1_000, 1_001)).toEqual([]);
    expect(buffer.tick(1_001, 1_001)).toEqual([
      loss(101, STEP, payload(102)),
      media(102, 2 * STEP),
    ]);
    expect(buffer.missing()).toBeNull();
  });

  test("the reorder packet cap causes controlled resync instead of loss bursts", () => {
    const { buffer } = started(0, 0);
    for (let seq = 2; seq < 2 + MAX_REORDER_PACKETS; seq++) {
      expect(buffer.push(seq, seq * STEP, payload(seq))).toEqual([]);
    }

    const overflowSeq = 2 + MAX_REORDER_PACKETS;
    expect(buffer.push(overflowSeq, overflowSeq * STEP, payload(overflowSeq))).toEqual([
      {
        kind: "resync",
        seq: overflowSeq,
        timestamp: overflowSeq * STEP,
        reason: "long-gap",
      },
      media(overflowSeq, overflowSeq * STEP),
    ]);
    expect(buffer.flush()).toEqual([]);
  });

  test("flush at the reorder cap preserves forced media and EOS trailing losses", () => {
    const { buffer } = started(0, 0);
    for (let seq = 2; seq < 2 + MAX_REORDER_PACKETS; seq++) {
      buffer.push(seq, seq * STEP, payload(seq));
    }

    const lastSeq = 2 + MAX_REORDER_PACKETS;
    const events = buffer.flush({ seq: lastSeq, timestamp: lastSeq * STEP });
    expect(events).toHaveLength(MAX_REORDER_PACKETS + 2);
    expect(events[0]).toEqual(loss(1, STEP, payload(2)));
    expect(events.slice(1, 1 + MAX_REORDER_PACKETS)).toEqual(
      Array.from({ length: MAX_REORDER_PACKETS }, (_, index) => {
        const seq = index + 2;
        return media(seq, seq * STEP);
      }),
    );
    expect(events[MAX_REORDER_PACKETS + 1]).toEqual(loss(lastSeq, lastSeq * STEP));
    expect(buffer.covers(lastSeq)).toBe(true);
    expect(buffer.flush()).toEqual([]);
  });

  test("flush through the EOS horizon generates trailing losses without nextPayload", () => {
    const { buffer } = started(0, 0);
    const events = buffer.flush({ seq: 3, timestamp: 3 * STEP });
    expect(events).toEqual([loss(1, STEP), loss(2, 2 * STEP), loss(3, 3 * STEP)]);
    expect(events.every((event) => event.kind !== "loss" || !("nextPayload" in event))).toBe(true);
    expect(buffer.covers(3)).toBe(true);
    expect(buffer.flush()).toEqual([]);
  });

  test("a long trailing loss is capped and resynchronized", () => {
    const { buffer } = started(0, 0);
    const events = buffer.flush({ seq: 12, timestamp: 12 * STEP });
    expect(events.slice(0, 10).every((event) => event.kind === "loss")).toBe(true);
    expect(events).toHaveLength(11);
    expect(events[10]).toEqual({
      kind: "resync",
      seq: 13,
      timestamp: 13 * STEP,
      reason: "long-gap",
    });
    expect(events.some((event) => event.kind === "media")).toBe(false);
  });

  test("an inconsistent EOS timestamp causes resync instead of invented losses", () => {
    const { buffer } = started(0, 0);
    expect(buffer.flush({ seq: 3, timestamp: 9999 })).toEqual([
      { kind: "resync", seq: 4, timestamp: (9999 + STEP) >>> 0, reason: "timestamp-discontinuity" },
    ]);
  });

  test("covers buffered, released, lost, and wrapped sequences for EOS", () => {
    const { buffer } = started(65_535, 0xfffffc40);
    expect(buffer.covers(65_535)).toBe(true);
    expect(buffer.covers(0)).toBe(false);

    buffer.push(1, (0xfffffc40 + 2 * STEP) >>> 0, payload(1));
    expect(buffer.covers(1)).toBe(true);
    expect(buffer.covers(0)).toBe(false);
    expect(buffer.flush()).toEqual([
      loss(0, (0xfffffc40 + STEP) >>> 0, payload(1)),
      media(1, (0xfffffc40 + 2 * STEP) >>> 0),
    ]);
    expect(buffer.covers(0)).toBe(true);
    expect(buffer.covers(1)).toBe(true);
    expect(buffer.covers(2)).toBe(false);
  });

  test("reset clears startup, slots, coverage and missing state before a new stream", () => {
    const { buffer, now } = started();
    buffer.push(START_SEQ + 2, START_TIMESTAMP + 2 * STEP, payload(START_SEQ + 2));
    expect(buffer.missing()).not.toBeNull();

    buffer.reset();
    expect(buffer.missing()).toBeNull();
    expect(buffer.covers(START_SEQ)).toBe(false);
    expect(buffer.covers(START_SEQ + 2)).toBe(false);
    expect(buffer.tick(1_000, 1_000)).toEqual([]);
    expect(buffer.flush()).toEqual([]);

    now.t = 100;
    expect(buffer.push(7, 50_000, payload(7))).toEqual([]);
    expect(buffer.missing()).toBeNull();
    expect(buffer.tick(159)).toEqual([]);
    expect(buffer.tick(160)).toEqual([media(7, 50_000)]);
  });

  test("uses the negotiated timestamp step for gap losses and late packets", () => {
    for (const step of [240, 480]) {
      const now = { t: 0 };
      const buffer = new ReorderBuffer(() => now.t, 20, step);
      expect(buffer.push(100, 0, payload(100))).toEqual([]);
      expect(buffer.push(102, 2 * step, payload(102))).toEqual([]);
      expect(buffer.tick(19, 40)).toEqual([]);
      now.t = 20;
      expect(buffer.tick(20, 40)).toEqual([media(100, 0)]);
      expect(buffer.tick(39, 40)).toEqual([]);
      now.t = 40;
      expect(buffer.tick(40, 40)).toEqual([loss(101, step, payload(102)), media(102, 2 * step)]);
      expect(buffer.push(101, step, payload(101))).toEqual([]);
    }
  });

  test("an empty buffer covers nothing and flush is empty", () => {
    const buffer = new ReorderBuffer(() => 0);
    expect(buffer.covers(0)).toBe(false);
    expect(buffer.missing()).toBeNull();
    expect(buffer.flush()).toEqual([]);
  });
});
