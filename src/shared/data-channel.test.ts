import { describe, expect, test } from "vitest";
import { createFlacDataChannelWriter, waitDataChannelOpen } from "./data-channel.ts";
import { decodeFlacFrame } from "./flac-channel.ts";
import { FakeDataChannel } from "../test/fake-data-channel.ts";

function createChannel(): FakeDataChannel & { sent: Uint8Array[] } {
  const sent: Uint8Array[] = [];
  const channel = new FakeDataChannel({
    onSend: (data) => sent.push(data as Uint8Array),
  });
  return Object.assign(channel, { sent });
}

const init = { type: "init" as const, sampleIndex: 0n, sampleCount: 0, payload: new Uint8Array([1, 2, 3]) };

describe("FLAC DataChannel writer", () => {
  test("waits for open", async () => {
    const channel = createChannel();
    channel.readyState = "connecting";
    const waiting = waitDataChannelOpen(channel, 1000);
    channel.readyState = "open";
    channel.emit("open");
    await waiting;
  });

  test("serializes valid frames", async () => {
    const channel = createChannel();
    const writer = createFlacDataChannelWriter({ channel });
    await writer.send(init);
    await writer.send({ type: "audio", sampleIndex: 0n, sampleCount: 960, payload: new Uint8Array([4]) });
    await writer.finish(960n);
    expect(channel.sent.map((bytes) => decodeFlacFrame(bytes).type)).toEqual(["init", "audio", "end"]);
  });

  test("high watermark waits for the low event", async () => {
    const channel = createChannel();
    channel.bufferedAmount = 2_000_000;
    const writer = createFlacDataChannelWriter({ channel, highWatermark: 1000, lowWatermark: 100 });
    let settled = false;
    const sending = writer.send(init).then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(channel.sent).toHaveLength(0);
    channel.bufferedAmount = 50;
    channel.emit("bufferedamountlow");
    await sending;
    expect(channel.sent).toHaveLength(1);
  });

  test("abort interrupts backpressure", async () => {
    const channel = createChannel();
    channel.bufferedAmount = 2_000_000;
    const writer = createFlacDataChannelWriter({ channel, highWatermark: 1000, lowWatermark: 100 });
    const sending = writer.send(init);
    writer.abort();
    await expect(sending).rejects.toThrow("aborted");
  });

  test("finish waits for a zero buffered amount", async () => {
    const channel = createChannel();
    const writer = createFlacDataChannelWriter({ channel });
    channel.bufferedAmount = 100;
    let done = false;
    const finishing = writer.finish(0n).then(() => {
      done = true;
    });
    await Promise.resolve();
    expect(done).toBe(false);
    channel.bufferedAmount = 0;
    channel.emit("bufferedamountlow");
    await finishing;
    expect(done).toBe(true);
  });

  test("error interrupts backpressure immediately", async () => {
    const channel = createChannel();
    channel.bufferedAmount = 2_000_000;
    const writer = createFlacDataChannelWriter({ channel, highWatermark: 1000, lowWatermark: 100 });
    const sending = writer.send(init);
    await Promise.resolve();
    channel.emit("error");
    await expect(sending).rejects.toThrow("DataChannel error");
  });

  test("close after end may finish draining without a capture error", async () => {
    const channel = createChannel();
    channel.bufferedAmount = 100;
    const writer = createFlacDataChannelWriter({ channel });
    const finishing = writer.finish(0n);
    await Promise.resolve();
    await Promise.resolve();
    expect(writer.endSent).toBe(true);
    channel.close();
    await finishing;
  });

  test("close before end rejects finalization", async () => {
    const channel = createChannel();
    channel.readyState = "closing";
    const writer = createFlacDataChannelWriter({ channel });
    await expect(writer.finish(0n)).rejects.toThrow("closing");
  });
});
