import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { createCastSession as createFromPage } from "../server/static/index.js";
import { createCastSession, type CastPeer, type CastSender, type CastSession, type CastTimers } from "./cast-session.ts";
import { CONNECT_TIMEOUT_MS, EOS_WAIT_MS, FINISH_TIMEOUT_MS, PCM_FORMAT } from "./constants.ts";
import type { ServerMessage } from "./messages.ts";
import { fakeTimers, flush, testAnswerSdp, testOfferSdp } from "../test/fixtures.ts";

type Factory = (options: {
  peer: CastPeer;
  sender: CastSender;
  timers: CastTimers;
  codec?: "opus" | "flac";
  volume?: number;
}) => CastSession;

function fakePeer(sdp = testOfferSdp()) {
  const calls = { connected: [] as number[], closed: 0, stopped: 0, answers: [] as string[] };
  let release: ((err?: Error) => void) | undefined;
  return {
    calls,
    peer: {
      gatherOffer: async () => sdp,
      async setAnswer(answer: string) {
        calls.answers.push(answer);
      },
      waitConnected(timeoutMs: number) {
        calls.connected.push(timeoutMs);
        return new Promise<void>((resolve, reject) => {
          release = (err) => err ? reject(err) : resolve();
        });
      },
      stopSending() {
        calls.stopped += 1;
      },
      close() {
        calls.closed += 1;
      },
    } satisfies CastPeer,
    connect() {
      release?.();
    },
    fail(err: Error) {
      release?.(err);
    },
  };
}

function fakeSender() {
  const sent: ServerMessage[] = [];
  return {
    sent,
    sender: {
      open: true,
      send(message: ServerMessage) {
        sent.push(message);
      },
    } satisfies CastSender,
  };
}

function ids(session: CastSession) {
  return { sessionId: session.sessionId, offerId: session.offerId };
}

async function answer(session: CastSession, sdp = testAnswerSdp(session.codec)): Promise<void> {
  session.onMessage({
    v: 1,
    type: "answer",
    ...ids(session),
    codec: session.codec,
    ...(session.codec === "opus" ? { opus: { profile: "20-280" } } : {}),
    sdp,
  });
  await flush();
}

async function activate(session: CastSession): Promise<void> {
  session.onMessage({ v: 1, type: "active", ...ids(session) });
  await flush();
}

function cases(create: Factory): void {
  test("offer carries codec, format and IDs", async () => {
    const clock = fakeTimers();
    const media = fakePeer(testOfferSdp("flac"));
    const wire = fakeSender();
    const session = create({ peer: media.peer, sender: wire.sender, timers: clock.timers, codec: "flac", volume: 40 });
    const starting = session.start();
    await flush();
    expect(wire.sent[0]).toEqual({ v: 1, type: "volume", level: 40, seq: 1 });
    expect(wire.sent[1]).toEqual({ v: 1, type: "offer", ...ids(session), codec: "flac", format: PCM_FORMAT, sdp: expect.any(String) });
    session.abort();
    await expect(starting).rejects.toThrow();
  });

  test("connected is not casting before correlated active", async () => {
    const clock = fakeTimers();
    const media = fakePeer();
    const wire = fakeSender();
    const session = create({ peer: media.peer, sender: wire.sender, timers: clock.timers });
    const starting = session.start();
    await flush();
    await answer(session);
    media.connect();
    await flush();
    expect(session.state).toBe("connecting");
    session.onMessage({ v: 1, type: "active", sessionId: session.sessionId, offerId: "10000000-0000-4000-8000-000000000999" });
    await flush();
    expect(session.state).toBe("connecting");
    await activate(session);
    await starting;
    expect(session.state).toBe("casting");
  });

  test("active may arrive before waitConnected resolves", async () => {
    const clock = fakeTimers();
    const media = fakePeer();
    const wire = fakeSender();
    const session = create({ peer: media.peer, sender: wire.sender, timers: clock.timers });
    const starting = session.start();
    await flush();
    await answer(session);
    await activate(session);
    media.connect();
    await starting;
    expect(session.state).toBe("casting");
  });

  test("answer timeout is terminal and sends no eos", async () => {
    const clock = fakeTimers();
    const media = fakePeer();
    const wire = fakeSender();
    const session = create({ peer: media.peer, sender: wire.sender, timers: clock.timers });
    const starting = session.start();
    await flush();
    clock.fire(CONNECT_TIMEOUT_MS);
    await expect(starting).rejects.toThrow("answer timeout");
    expect(media.calls.closed).toBe(1);
    expect(wire.sent.some((message) => message.type === "eos")).toBe(false);
  });

  test("nonfatal volume errors are ignored, matching fatal errors are not", async () => {
    const clock = fakeTimers();
    const media = fakePeer();
    const wire = fakeSender();
    const session = create({ peer: media.peer, sender: wire.sender, timers: clock.timers });
    const starting = session.start();
    await flush();
    await answer(session);
    media.connect();
    await activate(session);
    await starting;
    session.onMessage({ v: 1, type: "error", code: "volume_unavailable", fatal: false, message: "unavailable" });
    expect(session.state).toBe("casting");
    session.onMessage({ v: 1, type: "error", ...ids(session), code: "media_failed", fatal: true, message: "failed" });
    expect(session.state).toBe("done");
    expect(media.calls.closed).toBe(1);
  });

  test("Opus EOS contains last RTP values and finish waits for finished", async () => {
    const clock = fakeTimers();
    const media = fakePeer();
    const wire = fakeSender();
    const session = create({ peer: media.peer, sender: wire.sender, timers: clock.timers });
    const starting = session.start();
    await flush();
    await answer(session);
    media.connect();
    await activate(session);
    await starting;
    const finishing = session.finish({ hold: true, seq: 9, timestamp: 9000 });
    clock.fire(EOS_WAIT_MS);
    await flush();
    expect(wire.sent.at(-1)).toEqual({ v: 1, type: "eos", ...ids(session), lastSeq: 9, lastTimestamp: 9000 });
    expect(media.calls.closed).toBe(0);
    session.onMessage({ v: 1, type: "finished", ...ids(session) });
    await finishing;
    expect(session.state).toBe("done");
    expect(media.calls.closed).toBe(1);
  });

  test("FLAC finalizer sends no JSON eos and still waits for finished", async () => {
    const clock = fakeTimers();
    const media = fakePeer(testOfferSdp("flac"));
    const wire = fakeSender();
    const session = create({ peer: media.peer, sender: wire.sender, timers: clock.timers, codec: "flac" });
    const starting = session.start();
    await flush();
    await answer(session);
    media.connect();
    await activate(session);
    await starting;
    let finalized = 0;
    const finishing = session.finish({ finalize: () => { finalized += 1; } });
    await flush();
    expect(finalized).toBe(1);
    expect(wire.sent.some((message) => message.type === "eos")).toBe(false);
    session.onMessage({ v: 1, type: "finished", ...ids(session) });
    await finishing;
  });

  test("a hung finalizer is interrupted by the finish timeout", async () => {
    const clock = fakeTimers();
    const media = fakePeer(testOfferSdp("flac"));
    const wire = fakeSender();
    const session = create({ peer: media.peer, sender: wire.sender, timers: clock.timers, codec: "flac" });
    const starting = session.start();
    await flush();
    await answer(session);
    media.connect();
    await activate(session);
    await starting;
    const finishing = session.finish({ finalize: () => new Promise<void>(() => {}) });
    await flush();
    clock.fire(FINISH_TIMEOUT_MS);
    await expect(finishing).rejects.toThrow("finished timeout");
    expect(session.state).toBe("done");
    expect(media.calls.closed).toBe(1);
  });

  test("matching replacement aborts finish, stale replacement is ignored", async () => {
    const clock = fakeTimers();
    const media = fakePeer();
    const wire = fakeSender();
    const session = create({ peer: media.peer, sender: wire.sender, timers: clock.timers });
    const starting = session.start();
    await flush();
    await answer(session);
    media.connect();
    await activate(session);
    await starting;
    session.onMessage({ v: 1, type: "replaced", sessionId: session.sessionId, offerId: "10000000-0000-4000-8000-000000000999" });
    expect(session.state).toBe("casting");
    const finishing = session.finish({ hold: false, seq: 1, timestamp: 960 });
    session.onMessage({ v: 1, type: "replaced", ...ids(session) });
    await expect(finishing).rejects.toThrow("replaced");
    expect(session.replaced).toBe(true);
    expect(media.calls.closed).toBe(1);
  });
  test("a matching answer with the wrong codec fails immediately", async () => {
    const media = fakePeer();
    const session = create({ peer: media.peer, sender: fakeSender().sender, timers: fakeTimers().timers });
    const starting = session.start();
    await flush();
    session.onMessage({
      v: 1,
      type: "answer",
      ...ids(session),
      codec: session.codec === "opus" ? "flac" : "opus",
      sdp: testAnswerSdp(),
    });
    await expect(starting).rejects.toThrow("answer codec does not match offer");
    expect(session.state).toBe("done");
    expect(media.calls.closed).toBe(1);
  });

  test("preserves the server error code and profile for invalid media", async () => {
    const clock = fakeTimers();
    const media = fakePeer();
    const session = create({ peer: media.peer, sender: fakeSender().sender, timers: clock.timers });
    const starting = session.start();
    await flush();
    session.onMessage({ v: 1, type: "error", code: "invalid_media", fatal: true, message: "bad TOC", profile: "10-120" });
    await expect(starting).rejects.toMatchObject({ code: "invalid_media", profile: "10-120" });
  });

  test("active timeout interrupts a pending peer readiness wait", async () => {
    const clock = fakeTimers();
    const media = fakePeer();
    const peer = {
      ...media.peer,
      waitConnected: () => new Promise<void>(() => {}),
    };
    const session = create({ peer, sender: fakeSender().sender, timers: clock.timers });
    const starting = session.start();
    await flush();
    await answer(session);
    await flush();
    clock.fire(CONNECT_TIMEOUT_MS);
    await expect(starting).rejects.toThrow("active timeout");
    expect(session.state).toBe("done");
    expect(media.calls.closed).toBe(1);
  });
}

describe("shared cast session", () => {
  cases(createCastSession);
});

describe("bundled cast session", () => {
  cases(createFromPage as unknown as Factory);
});

test("index.js matches the frontend build", () => {
  const directory = mkdtempSync(join(tmpdir(), "solocast-cast-session-"));
  const outfile = join(directory, "index.js");
  try {
    const result = spawnSync("bun", ["build", "src/server/frontend/index.ts", "--outfile", outfile, "--target", "browser", "--format", "esm"], {
      cwd: new URL("../..", import.meta.url),
      encoding: "utf8",
    });
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(outfile)).toEqual(readFileSync(new URL("../server/static/index.js", import.meta.url)));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
