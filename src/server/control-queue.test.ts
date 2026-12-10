import { expect, test } from "vitest";
import { queueControlMessage, shiftControlMessage, type PendingControl } from "./control.ts";
import type { ControlMessage } from "../shared/messages.ts";

function volume(level: number): ControlMessage {
  return { v: 1, type: "volume", level, seq: level };
}

function hello(): ControlMessage {
  return { v: 1, type: "hello", capabilities: { codecs: [] } };
}

test("consecutive volume messages coalesce to the newest queued value", () => {
  const pending: PendingControl[] = [];
  const tail = { volume: false };

  queueControlMessage(pending, { message: volume(10) }, tail);
  queueControlMessage(pending, { message: volume(20) }, tail);
  queueControlMessage(pending, { message: volume(30) }, tail);

  expect(pending).toHaveLength(1);
  expect(pending[0]?.message).toEqual(volume(30));
  expect(tail.volume).toBe(true);
});

test("volume messages separated by another message keep their order", () => {
  const pending: PendingControl[] = [];
  const tail = { volume: false };

  queueControlMessage(pending, { message: volume(10) }, tail);
  queueControlMessage(pending, { message: hello() }, tail);
  queueControlMessage(pending, { message: volume(20) }, tail);

  expect(pending.map((item) => item.message?.type)).toEqual(["volume", "hello", "volume"]);
  expect(pending[0]?.message).toEqual(volume(10));
  expect(pending[2]?.message).toEqual(volume(20));
});

test("volume messages separated by an error item are not coalesced", () => {
  const pending: PendingControl[] = [];
  const tail = { volume: false };
  const error = new Error("bad frame");

  queueControlMessage(pending, { message: volume(10) }, tail);
  queueControlMessage(pending, { error }, tail);
  queueControlMessage(pending, { message: volume(20) }, tail);

  expect(pending).toHaveLength(3);
  expect(pending[0]?.message).toEqual(volume(10));
  expect(pending[1]?.error).toBe(error);
  expect(pending[2]?.message).toEqual(volume(20));
});

test("shift keeps the tail state for a non-empty queue and resets it when empty", () => {
  const pending: PendingControl[] = [];
  const tail = { volume: false };

  queueControlMessage(pending, { message: volume(10) }, tail);
  queueControlMessage(pending, { message: hello() }, tail);
  queueControlMessage(pending, { message: volume(20) }, tail);

  expect(shiftControlMessage(pending, tail)?.message).toEqual(volume(10));
  expect(tail.volume).toBe(true);

  queueControlMessage(pending, { message: volume(30) }, tail);
  expect(pending.map((item) => item.message?.type)).toEqual(["hello", "volume"]);
  expect(pending[1]?.message).toEqual(volume(30));

  shiftControlMessage(pending, tail);
  shiftControlMessage(pending, tail);
  expect(pending).toHaveLength(0);
  expect(tail.volume).toBe(false);
});
