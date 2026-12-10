import { describe, expect, test } from "vitest";
import type { AnswerMessage, ControlMessage, EosMessage, OfferMessage } from "../shared/messages.ts";
import { deferred, flush, offer, waitFor } from "../test/fixtures.ts";
import { MAX_MESSAGE_BYTES } from "../shared/constants.ts";
import { encodeMessage, utf8Length } from "../shared/protocol.ts";
import { createEngine, type EnginePeer } from "./engine.ts";
import type { MediaSession } from "./media.ts";
import { stubMedia } from "../test/media.ts";

function peer() {
  const sent: ControlMessage[] = [];
  return {
    sent,
    peer: {
      send(message: ControlMessage) {
        sent.push(message);
      },
      close() {},
    } satisfies EnginePeer,
  };
}

function media(codec: "opus" | "flac") {
  const answer = deferred<string>();
  const ready = deferred();
  const drain = deferred();
  const calls = { activate: 0, abort: 0, close: 0, finish: 0 };
  const session: MediaSession = {
    codec,
    negotiate: () => answer.promise,
    waitReady: () => ready.promise,
    activate() {
      calls.activate += 1;
    },
    finish(_eos?: EosMessage) {
      calls.finish += 1;
      return drain.promise;
    },
    close() {
      calls.close += 1;
    },
    abort() {
      calls.abort += 1;
      answer.reject(new Error("aborted"));
      ready.reject(new Error("aborted"));
      drain.reject(new Error("aborted"));
    },
  };
  return { session, answer, ready, drain, calls };
}

function immediateMedia(answer: string): MediaSession {
  return stubMedia({ negotiate: async () => answer });
}

function answerEnvelope(message: OfferMessage, sdp: string): AnswerMessage {
  return {
    v: 1,
    type: "answer",
    sessionId: message.sessionId,
    offerId: message.offerId,
    codec: message.codec,
    ...(message.codec === "opus" ? { opus: { profile: message.opus!.profile } } : {}),
    sdp,
  };
}

function sdpAtAnswerLimit(message: OfferMessage): string {
  const empty = answerEnvelope(message, "");
  return "x".repeat(MAX_MESSAGE_BYTES - utf8Length(JSON.stringify(empty)));
}

describe("engine pending/active state", () => {
  test("keeps active playing until pending is ready", async () => {
    const first = media("opus");
    const second = media("flac");
    const sessions = [first, second];
    const engine = createEngine({ createMedia: () => sessions.shift()!.session });
    const a = peer();
    const b = peer();
    const firstOffer = offer(1);
    engine.offer(a.peer, firstOffer);
    first.answer.resolve("answer-a");
    await flush();
    first.ready.resolve();
    await flush();
    expect(first.calls.activate).toBe(1);
    expect(a.sent.map((message) => message.type)).toEqual(["answer", "active"]);

    engine.offer(b.peer, offer(2, "flac"));
    second.answer.resolve("answer-b");
    await flush();
    expect(first.calls.abort).toBe(0);
    expect(first.calls.activate).toBe(1);
    expect(second.calls.activate).toBe(0);
    second.ready.resolve();
    await flush();
    expect(first.calls.abort).toBe(1);
    expect(second.calls.activate).toBe(1);
    expect(a.sent.at(-1)).toMatchObject({ type: "replaced", sessionId: firstOffer.sessionId });
    expect(b.sent.at(-1)).toMatchObject({ type: "active" });
    expect(engine.activeCodec).toBe("flac");
  });

  test("failed pending leaves active untouched", async () => {
    const first = media("opus");
    const second = media("opus");
    const sessions = [first, second];
    const engine = createEngine({ createMedia: () => sessions.shift()!.session });
    const a = peer();
    const b = peer();
    engine.offer(a.peer, offer(1));
    first.answer.resolve("a");
    await flush();
    first.ready.resolve();
    await flush();
    engine.offer(b.peer, offer(2));
    second.answer.reject(new Error("bad sdp"));
    await flush();
    expect(first.calls.abort).toBe(0);
    expect(engine.activeId).toBe(offer(1).sessionId);
    expect(b.sent.at(-1)).toMatchObject({ type: "error", code: "negotiation_failed", fatal: true });
  });

  test("failed candidate allocation preserves active and promotable pending", async () => {
    const active = media("opus");
    const pending = media("flac");
    const sessions = [active, pending];
    const engine = createEngine({
      createMedia: () => {
        const next = sessions.shift();
        if (!next) {
          throw new Error("allocation failed");
        }
        return next.session;
      },
    });
    const a = peer();
    const b = peer();
    const candidate = peer();
    const activeOffer = offer(1);
    const pendingOffer = offer(2, "flac");
    const failedOffer = offer(3);
    engine.offer(a.peer, activeOffer);
    active.answer.resolve("a");
    await flush();
    active.ready.resolve();
    await flush();
    engine.offer(b.peer, pendingOffer);

    engine.offer(candidate.peer, failedOffer);

    expect(candidate.sent).toHaveLength(1);
    expect(candidate.sent[0]).toMatchObject({
      type: "error",
      code: "cast_unavailable",
      fatal: true,
      sessionId: failedOffer.sessionId,
      offerId: failedOffer.offerId,
    });
    expect(engine.activeId).toBe(activeOffer.sessionId);
    expect(engine.pendingId).toBe(pendingOffer.sessionId);
    expect(active.calls.abort).toBe(0);
    expect(pending.calls.abort).toBe(0);
    expect(b.sent.some((message) => message.type === "replaced")).toBe(false);

    pending.answer.resolve("b");
    await flush();
    pending.ready.resolve();
    await flush();

    expect(pending.calls.activate).toBe(1);
    expect(engine.activeId).toBe(pendingOffer.sessionId);
    expect(engine.pendingId).toBeUndefined();
    expect(active.calls.abort).toBe(1);
    expect(a.sent.filter((message) => message.type === "replaced")).toHaveLength(1);
    expect(b.sent.at(-1)).toMatchObject({ type: "active", sessionId: pendingOffer.sessionId });
  });

  test("stale pending cannot become active after being superseded", async () => {
    const first = media("opus");
    const second = media("opus");
    const sessions = [first, second];
    const engine = createEngine({ createMedia: () => sessions.shift()!.session });
    const socket = peer();
    engine.offer(socket.peer, offer(1));
    engine.offer(socket.peer, offer(2));
    const replacements = () => socket.sent.filter((message) => message.type === "replaced" && message.sessionId === offer(1).sessionId);
    expect(first.calls.abort).toBe(1);
    expect(replacements()).toHaveLength(1);
    first.answer.resolve("stale");
    first.ready.resolve();
    await flush();
    expect(first.calls.activate).toBe(0);
    expect(first.calls.abort).toBe(1);
    expect(replacements()).toHaveLength(1);
    expect(socket.sent.some((message) => message.type === "active" && message.sessionId === offer(1).sessionId)).toBe(false);
    second.answer.resolve("current");
    await flush();
    second.ready.resolve();
    await flush();
    expect(second.calls.activate).toBe(1);
    expect(socket.sent.filter((message) => message.type === "active")).toHaveLength(1);
  });

  test("late work and old-owner drops cannot revive superseded media", async () => {
    const a = media("opus");
    const b = media("flac");
    const c = media("opus");
    const sessions = [a, b, c];
    const engine = createEngine({ createMedia: () => sessions.shift()!.session });
    const peerA = peer();
    const peerB = peer();
    const peerC = peer();
    const offerA = offer(1);
    const offerB = offer(2, "flac");
    const offerC = offer(3);
    engine.offer(peerA.peer, offerA);
    a.answer.resolve("a");
    await flush();
    a.ready.resolve();
    await flush();
    engine.offer(peerB.peer, offerB);
    engine.offer(peerC.peer, offerC);
    expect(b.calls.abort).toBe(1);

    b.answer.resolve("stale-b");
    b.ready.resolve();
    await flush();
    expect(b.calls.activate).toBe(0);
    expect(peerB.sent.some((message) => message.type === "answer" || message.type === "active")).toBe(false);

    c.answer.resolve("c");
    await flush();
    c.ready.resolve();
    await flush();
    expect(engine.activeId).toBe(offerC.sessionId);
    expect(a.calls.abort).toBe(1);
    expect(c.calls.activate).toBe(1);
    engine.drop(peerA.peer);
    engine.drop(peerB.peer);
    expect(c.calls.abort).toBe(0);
    expect(engine.activeId).toBe(offerC.sessionId);

    engine.drop(peerC.peer);
    engine.drop(peerC.peer);
    expect(c.calls.abort).toBe(1);
    expect(engine.idle).toBe(true);
  });

  test("finished waits for media drain", async () => {
    const current = media("opus");
    const engine = createEngine({ createMedia: () => current.session });
    const socket = peer();
    const currentOffer = offer(1);
    engine.offer(socket.peer, currentOffer);
    current.answer.resolve("a");
    await flush();
    current.ready.resolve();
    await flush();
    engine.noteEos(socket.peer, {
      v: 1,
      type: "eos",
      sessionId: currentOffer.sessionId,
      offerId: currentOffer.offerId,
      lastSeq: 5,
      lastTimestamp: 5000,
    });
    await flush();
    expect(current.calls.finish).toBe(1);
    expect(socket.sent.some((message) => message.type === "finished")).toBe(false);
    current.drain.resolve();
    await flush();
    expect(current.calls.close).toBe(1);
    expect(socket.sent.at(-1)).toMatchObject({ type: "finished", sessionId: currentOffer.sessionId });
    expect(engine.idle).toBe(true);
  });

  test("stale and duplicate EOS do not disturb the active session or finish twice", async () => {
    const current = media("opus");
    const engine = createEngine({ createMedia: () => current.session });
    const socket = peer();
    const other = peer();
    const currentOffer = offer(1);
    engine.offer(socket.peer, currentOffer);
    current.answer.resolve("a");
    await flush();
    current.ready.resolve();
    await flush();

    engine.noteEos(socket.peer, { ...currentOffer, type: "eos", offerId: offer(2).offerId });
    engine.noteEos(other.peer, { ...currentOffer, type: "eos" });
    expect(current.calls.finish).toBe(0);
    expect(socket.sent.some((message) => message.type === "error")).toBe(false);
    expect(other.sent).toEqual([]);

    engine.noteEos(socket.peer, { ...currentOffer, type: "eos" });
    engine.noteEos(socket.peer, { ...currentOffer, type: "eos" });
    await flush();
    expect(current.calls.finish).toBe(1);
    current.drain.resolve();
    await flush();
    expect(socket.sent.filter((message) => message.type === "finished")).toHaveLength(1);
  });

  test("owner close aborts only sessions it owns", async () => {
    const activeMedia = media("opus");
    const pendingMedia = media("opus");
    const sessions = [activeMedia, pendingMedia];
    const engine = createEngine({ createMedia: () => sessions.shift()!.session });
    const a = peer();
    const b = peer();
    engine.offer(a.peer, offer(1));
    activeMedia.answer.resolve("a");
    await flush();
    activeMedia.ready.resolve();
    await flush();
    engine.offer(b.peer, offer(2));
    engine.drop(a.peer);
    expect(activeMedia.calls.abort).toBe(1);
    expect(pendingMedia.calls.abort).toBe(0);
    expect(engine.pendingId).toBe(offer(2).sessionId);
  });

  test("FLAC in-band end finishes through the same drain barrier", async () => {
    const current = media("flac");
    const engine = createEngine({ createMedia: () => current.session });
    const socket = peer();
    engine.offer(socket.peer, offer(1, "flac"));
    current.answer.resolve("a");
    await flush();
    current.ready.resolve();
    await flush();
    current.session.onEnd?.();
    await flush();
    expect(current.calls.finish).toBe(1);
    current.drain.resolve();
    await flush();
    expect(socket.sent.at(-1)?.type).toBe("finished");
  });

  test("preserves watchdog error codes on the control wire", async () => {
    const current = immediateMedia("a");
    const engine = createEngine({ createMedia: () => current });
    const socket = peer();
    engine.offer(socket.peer, offer(1));
    await flush();
    await flush();
    current.onError?.(Object.assign(new Error("RTP idle"), { code: "rtp_timeout" }));
    await flush();
    expect(socket.sent.at(-1)).toMatchObject({ type: "error", code: "rtp_timeout", fatal: true });
  });

  test("preserves playback_error on the control wire", async () => {
    const current = immediateMedia("a");
    const engine = createEngine({ createMedia: () => current });
    const socket = peer();
    engine.offer(socket.peer, offer(1));
    await flush();
    await flush();
    current.onError?.(Object.assign(new Error("playback write timeout"), { code: "playback_error" }));
    await flush();
    expect(socket.sent.at(-1)).toMatchObject({ type: "error", code: "playback_error", fatal: true });
  });

  test("does not send active after a synchronous activation failure", async () => {
    const failing: MediaSession = {
      ...immediateMedia("a"),
      activate() {
        this.onError?.(Object.assign(new Error("ICE failed"), { code: "ice_failed" }));
      },
    };
    const engine = createEngine({ createMedia: () => failing });
    const socket = peer();
    engine.offer(socket.peer, offer(1));
    await flush();
    await flush();

    expect(socket.sent).toContainEqual(expect.objectContaining({ type: "error", code: "ice_failed", fatal: true }));
    expect(socket.sent.some((message) => message.type === "active")).toBe(false);
  });

  test("uses a structured finish timeout instead of matching diagnostic text", async () => {
    const hanging: MediaSession = {
      ...immediateMedia("a"),
      finish: () => new Promise<void>(() => {}),
    };
    const engine = createEngine({ createMedia: () => hanging, finishTimeoutMs: 5 });
    const socket = peer();
    engine.offer(socket.peer, offer(1));
    await flush();
    await flush();
    engine.noteEos(socket.peer, { ...offer(1), type: "eos" });
    await waitFor(() => socket.sent.some((message) => message.type === "error"));
    expect(socket.sent.at(-1)).toMatchObject({ type: "error", code: "finish_timeout" });

    const sameText: MediaSession = {
      ...immediateMedia("a"),
      finish: async () => {
        throw Object.assign(new Error("finish timeout"), { code: "playback_failed" });
      },
    };
    const other = peer();
    const second = createEngine({ createMedia: () => sameText });
    second.offer(other.peer, offer(2));
    await flush();
    await flush();
    second.noteEos(other.peer, { ...offer(2), type: "eos" });
    await flush();
    expect(other.sent.at(-1)).toMatchObject({ type: "error", code: "playback_failed" });
  });

  test("accepts answers exactly at the serialized message limit for both codecs", async () => {
    for (const codec of ["opus", "flac"] as const) {
      const request = offer(1, codec);
      const sdp = sdpAtAnswerLimit(request);
      const expected = answerEnvelope(request, sdp);
      expect(utf8Length(JSON.stringify(expected))).toBe(MAX_MESSAGE_BYTES);
      const engine = createEngine({ createMedia: () => stubMedia({ codec, negotiate: async () => sdp }) });
      const socket = peer();

      engine.offer(socket.peer, request);
      await flush();
      await flush();

      expect(socket.sent).toContainEqual(expected);
      expect(engine.activeCodec).toBe(codec);
    }
  });

  test("an oversized answer fails only its pending session before waiting for media", async () => {
    const first = immediateMedia("a");
    const secondOffer = offer(2);
    const secondAnswer = `${sdpAtAnswerLimit(secondOffer)}x`;
    expect(utf8Length(JSON.stringify(answerEnvelope(secondOffer, secondAnswer)))).toBe(MAX_MESSAGE_BYTES + 1);
    let readyCalls = 0;
    let abortCalls = 0;
    const second = stubMedia({
      negotiate: async () => secondAnswer,
      waitReady: async () => {
        readyCalls += 1;
      },
      abort: () => {
        abortCalls += 1;
      },
    });
    const sessions = [first, second];
    const engine = createEngine({ createMedia: () => sessions.shift()! });
    const socket = peer();
    const limited = {
      ...socket.peer,
      send(message: ControlMessage) {
        encodeMessage(message);
        socket.sent.push(message);
      },
    };
    engine.offer(limited, offer(1));
    await flush();
    await flush();
    expect(engine.activeId).toBe(offer(1).sessionId);

    engine.offer(limited, secondOffer);
    await flush();

    expect(engine.activeId).toBe(offer(1).sessionId);
    expect(readyCalls).toBe(0);
    expect(abortCalls).toBe(1);
    expect(socket.sent.some((message) => message.type === "answer" && message.sessionId === secondOffer.sessionId)).toBe(false);
    expect(socket.sent.at(-1)).toMatchObject({
      type: "error",
      code: "invalid_answer",
      message: "answer too large",
      sessionId: secondOffer.sessionId,
    });
  });

  test("negotiation timeout closes a pending session", async () => {
    const hanging: MediaSession = {
      ...immediateMedia("a"),
      negotiate: () => new Promise<string>(() => {}),
    };
    const engine = createEngine({ createMedia: () => hanging, connectTimeoutMs: 5 });
    const socket = peer();
    engine.offer(socket.peer, offer(1));
    await waitFor(() => socket.sent.some((message) => message.type === "error"));
    expect(socket.sent.at(-1)).toMatchObject({ type: "error", code: "negotiation_failed" });
    expect(engine.pendingId).toBeUndefined();
  });
});
