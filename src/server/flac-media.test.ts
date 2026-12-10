import { expect, test } from "vitest";
import type { RTCDataChannel, RTCPeerConnection } from "werift";
import { FLAC_CHANNEL_LABEL, FLAC_CHANNEL_PROTOCOL } from "../shared/constants.ts";
import type { FlacDecoder } from "../shared/flac-codec.ts";
import { createFlacMedia } from "./flac-media.ts";
import { createMemoryPlayback } from "./playback.ts";
import { createDataPeer } from "../shared/peer.ts";
import { deferred, flush } from "../test/fixtures.ts";

function fakeFlacTransport() {
  let channelListener: ((channel: RTCDataChannel) => void) | undefined;
  let messageListener: ((data: unknown) => void) | undefined;
  const pc = {
    connectionStateChange: {
      subscribe() {
        return { unSubscribe() {} };
      },
    },
    onDataChannel: {
      subscribe(listener: (channel: RTCDataChannel) => void) {
        channelListener = listener;
        return {
          unSubscribe() {
            if (channelListener === listener) {
              channelListener = undefined;
            }
          },
        };
      },
    },
    close: async () => undefined,
  } as unknown as RTCPeerConnection;
  const channel = {
    label: FLAC_CHANNEL_LABEL,
    protocol: FLAC_CHANNEL_PROTOCOL,
    ordered: true,
    maxRetransmits: null,
    maxPacketLifeTime: null,
    onMessage: {
      subscribe(listener: (data: unknown) => void) {
        messageListener = listener;
        return {
          unSubscribe() {
            if (messageListener === listener) {
              messageListener = undefined;
            }
          },
        };
      },
    },
    onclose: undefined as (() => void) | undefined,
    close() {},
  } as unknown as RTCDataChannel;
  return {
    pc,
    channel,
    emitChannel(incoming: RTCDataChannel = channel) {
      channelListener?.(incoming);
    },
    emitMessage(data: unknown) {
      messageListener?.(data);
    },
    hasChannelListener() {
      return channelListener !== undefined;
    },
    hasMessageListener() {
      return messageListener !== undefined;
    },
  };
}

test("unexpected DataChannel close fails the active media session", async () => {
  const { pc, channel, emitChannel } = fakeFlacTransport();
  const errors: Error[] = [];
  const media = createFlacMedia({
    pc,
    createPlayback: () => createMemoryPlayback(),
    createDecoder: async () => ({
      sampleIndex: 0n,
      decode: () => [],
      finish() {},
      close() {},
    }),
  });
  media.onError = (err) => errors.push(err);
  emitChannel();
  await new Promise((resolve) => setTimeout(resolve, 0));
  media.activate();
  channel.onclose?.();
  expect(errors).toHaveLength(1);
  expect(errors[0]?.message).toContain("DataChannel closed");
  media.abort();
  channel.onclose?.();
  expect(errors).toHaveLength(1);
});

test("a second FLAC DataChannel is closed without disturbing the accepted channel", () => {
  const transport = fakeFlacTransport();
  const errors: Error[] = [];
  const media = createFlacMedia({
    pc: transport.pc,
    createPlayback: () => createMemoryPlayback(),
    createDecoder: async () => ({ sampleIndex: 0n, decode: () => [], finish() {}, close() {} }),
  });
  media.onError = (err) => errors.push(err);
  transport.emitChannel();
  let secondCloseCount = 0;
  const second = {
    ...transport.channel,
    close() {
      secondCloseCount += 1;
    },
  } as RTCDataChannel;

  transport.emitChannel(second);

  expect(secondCloseCount).toBe(1);
  expect(errors).toEqual([]);
  expect(transport.hasMessageListener()).toBe(true);
  media.abort();
});

test("FLAC dispose removes channel and message subscriptions", () => {
  const transport = fakeFlacTransport();
  const media = createFlacMedia({
    pc: transport.pc,
    createPlayback: () => createMemoryPlayback(),
    createDecoder: async () => ({ sampleIndex: 0n, decode: () => [], finish() {}, close() {} }),
  });
  transport.emitChannel();
  expect(transport.hasChannelListener()).toBe(true);
  expect(transport.hasMessageListener()).toBe(true);

  media.abort();
  media.abort();

  expect(transport.hasChannelListener()).toBe(false);
  expect(transport.hasMessageListener()).toBe(false);
  expect(transport.channel.onclose).toBeUndefined();
});

test("decoder rejection after abort does not escape as an unhandled rejection", async () => {
  const { pc, emitChannel, emitMessage } = fakeFlacTransport();
  const started = deferred<void>();
  const rejectDecoder = deferred<FlacDecoder>();
  const media = createFlacMedia({
    pc,
    createPlayback: () => createMemoryPlayback(),
    createDecoder: () => {
      started.resolve();
      return rejectDecoder.promise;
    },
  });
  emitChannel();
  emitMessage(new Uint8Array());
  await started.promise;
  media.onError = undefined;
  media.abort();
  rejectDecoder.reject(new Error("decoder failed"));
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    await flush();
    await new Promise<void>((resolve) => setImmediate(resolve));
    await flush();
    expect(unhandled).toEqual([]);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("pending FLAC messages are bounded while the decoder is unavailable", async () => {
  const { pc, emitChannel, emitMessage } = fakeFlacTransport();
  const errors: Error[] = [];
  const media = createFlacMedia({
    pc,
    createPlayback: () => createMemoryPlayback(),
    createDecoder: () => new Promise<FlacDecoder>(() => {}),
  });
  media.onError = (err) => errors.push(err);
  emitChannel();
  for (let index = 0; index < 129; index += 1) {
    emitMessage(new Uint8Array());
  }
  expect(errors).toHaveLength(1);
  expect(errors[0]?.message).toContain("pending input limit");
  media.abort();
});

test("negotiate returns the gathered FLAC answer with ICE candidates", async () => {
  const offerer = createDataPeer();
  const answerer = createDataPeer();
  const media = createFlacMedia({
    pc: answerer,
    createPlayback: () => createMemoryPlayback(),
    createDecoder: async () => ({ sampleIndex: 0n, decode: () => [], finish() {}, close() {} }),
  });
  try {
    offerer.createDataChannel(FLAC_CHANNEL_LABEL, { ordered: true, protocol: FLAC_CHANNEL_PROTOCOL });
    await offerer.setLocalDescription(await offerer.createOffer());
    const offer = offerer.localDescription?.sdp;
    expect(offer).toBeTruthy();

    const answer = await media.negotiate(offer!);

    expect(answer).toContain("a=candidate:");
    expect(answer).toContain("a=end-of-candidates");
  } finally {
    media.abort();
    await Promise.all([offerer.close(), answerer.close()]);
  }
});

test("negotiate rejects a gathered FLAC answer without host candidates", async () => {
  const offerer = createDataPeer();
  const answerer = createDataPeer();
  const setLocalDescription = answerer.setLocalDescription.bind(answerer);
  (answerer as any).setLocalDescription = async (description: { type: "answer"; sdp: string }) => {
    await setLocalDescription(description);
    const sdp = answerer.localDescription?.sdp
      .split(/\r?\n/)
      .filter((line) => !line.startsWith("a=candidate:"))
      .join("\r\n");
    Object.defineProperty(answerer, "localDescription", {
      configurable: true,
      value: { type: "answer", sdp },
    });
  };
  const media = createFlacMedia({
    pc: answerer,
    createPlayback: () => createMemoryPlayback(),
    createDecoder: async () => ({ sampleIndex: 0n, decode: () => [], finish() {}, close() {} }),
  });
  try {
    offerer.createDataChannel(FLAC_CHANNEL_LABEL, { ordered: true, protocol: FLAC_CHANNEL_PROTOCOL });
    await offerer.setLocalDescription(await offerer.createOffer());
    const offer = offerer.localDescription?.sdp;
    expect(offer).toBeTruthy();

    await expect(media.negotiate(offer!)).rejects.toThrow("missing host ICE candidate");
  } finally {
    media.abort();
    await Promise.all([offerer.close(), answerer.close()]);
  }
});
