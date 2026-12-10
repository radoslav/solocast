import { expect, test } from "vitest";
import { encodeMessage } from "../shared/protocol.ts";
import { fakeVolume, offer, openControl, openRawControl, helloMessage, waitFor } from "../test/fixtures.ts";
import { stubMedia } from "../test/media.ts";
import { startServer } from "./listen.ts";
import type { MediaSession } from "./media.ts";

function fakeMedia(aborts: number[], index: number, failNegotiation = false): MediaSession {
  return stubMedia({
    async negotiate() {
      if (failNegotiation) {
        throw new Error("bad sdp");
      }
      return "v=0";
    },
    abort() {
      aborts[index] = (aborts[index] ?? 0) + 1;
    },
  });
}

test("Opus-only client receives unsupported_profile with the selected profile", async () => {
  const server = await startServer({ bind: "127.0.0.1", port: 0, volume: fakeVolume(), createMedia: () => fakeMedia([], 0), opusLatencyProfile: "5-40" });
  try {
    const control = await openRawControl(server.port);
    control.socket.write(encodeMessage(helloMessage({ codecs: ["opus"], frameSizes: [20] })));
    await waitFor(() => control.lines.some((line) => JSON.parse(line).type === "error"));
    const error = JSON.parse(control.lines.find((line) => JSON.parse(line).type === "error")!);
    expect(error).toMatchObject({ code: "unsupported_profile", fatal: true, profile: "5-40" });
    control.socket.destroy();
  } finally {
    await server.stop();
  }
});

test("a client without the selected Opus frame keeps FLAC and gets a diagnostic profile", async () => {
  const server = await startServer({ bind: "127.0.0.1", port: 0, volume: fakeVolume(), createMedia: () => fakeMedia([], 0), opusLatencyProfile: "5-40" });
  try {
    const control = await openRawControl(server.port);
    control.socket.write(encodeMessage(helloMessage({ codecs: ["opus", "flac"], frameSizes: [20] })));
    await waitFor(() => control.lines.some((line) => JSON.parse(line).type === "ready"));
    const ready = JSON.parse(control.lines.find((line) => JSON.parse(line).type === "ready")!);
    expect(ready.capabilities.codecs).toEqual(["flac"]);
    expect(ready.capabilities.opus).toEqual({ profile: "5-40", features: ["nack", "fec"] });
    control.socket.destroy();
  } finally {
    await server.stop();
  }
});

test("TCP errors clean their own session and never preempt on accept", async () => {
  const aborts: number[] = [];
  let mediaIndex = 0;
  const server = await startServer({
    bind: "127.0.0.1",
    port: 0,
    volume: fakeVolume(),
    createMedia: () => {
      const index = mediaIndex++;
      return fakeMedia(aborts, index, index === 1);
    },
  });
  let first: Awaited<ReturnType<typeof openControl>> | undefined;
  let second: Awaited<ReturnType<typeof openControl>> | undefined;
  try {
    const firstConnection = await openControl(server.port);
    first = firstConnection;
    const secondConnection = await openControl(server.port);
    second = secondConnection;
    firstConnection.socket.write(encodeMessage(offer(1)));
    await waitFor(() => firstConnection.lines.some((line) => line.includes('"active"')));
    expect(aborts[0] ?? 0).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(aborts[0] ?? 0).toBe(0);

    secondConnection.socket.write(encodeMessage(offer(2)));
    await waitFor(() => secondConnection.lines.some((line) => line.includes("negotiation_failed")));
    expect(aborts[0] ?? 0).toBe(0);

    firstConnection.socket.write("not json\n");
    await waitFor(() => firstConnection.lines.some((line) => line.includes("invalid_message")));
    await waitFor(() => (aborts[0] ?? 0) === 1);
  } finally {
    first?.socket.destroy();
    second?.socket.destroy();
    await server.stop();
  }
});
