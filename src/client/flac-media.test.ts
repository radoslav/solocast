import { expect, test } from "vitest";
import type { RTCDataChannel, RTCPeerConnection } from "werift";
import { FRAME_SAMPLES } from "../shared/constants.ts";
import { createFlacDataChannelWriter, type FlacDataChannelWriter } from "../shared/data-channel.ts";
import type { FlacDecoder, FlacEncoder, FlacPcmBlock } from "../shared/flac-codec.ts";
import { decodeFlacFrame, type FlacFrame } from "../shared/flac-channel.ts";
import { createNodeFlacDecoder, createNodeFlacEncoder } from "../shared/flac-node.ts";
import { FlacClientMedia } from "./flac-media.ts";
import type { PcmSource } from "./wav.ts";

function makePcm(sampleCount: number, firstSample = 0): Buffer {
  const pcm = Buffer.alloc(sampleCount * 4);
  for (let sample = 0; sample < sampleCount; sample += 1) {
    const value = (((firstSample + sample) % 251) - 125) * 200;
    pcm.writeInt16LE(value, sample * 4);
    pcm.writeInt16LE(-value, sample * 4 + 2);
  }
  return pcm;
}

test("FLAC encodes a short PCM tail exactly and ends at its true sample index", async () => {
  const source: PcmSource = {
    nextFrame: async () => null,
    stop() {},
  };
  const pc = {
    localDescription: { sdp: "v=0" },
    dtlsTransports: [],
    createOffer: async () => ({ sdp: "v=0" }),
    setLocalDescription: async () => undefined,
    close: async () => undefined,
  } as unknown as RTCPeerConnection;
  const wire: FlacFrame[] = [];
  const channel = {
    readyState: "open",
    bufferedAmount: 0,
    bufferedAmountLowThreshold: 0,
    send(data: Uint8Array) {
      wire.push(decodeFlacFrame(data));
    },
    close() {},
    addEventListener() {},
    removeEventListener() {},
  } as unknown as RTCDataChannel;
  const writer = createFlacDataChannelWriter({ channel });
  const encoder = await createNodeFlacEncoder();
  const media = new FlacClientMedia(source, pc, channel, writer, encoder);
  let decoder: FlacDecoder | undefined;
  const full = makePcm(FRAME_SAMPLES);
  const tail = makePcm(13, FRAME_SAMPLES);
  const input = Buffer.concat([full, tail]);
  const sampleCount = input.length / 4;

  try {
    await media.sendPcm(full);
    await media.sendPcm(tail);
    await media.finalize();

    expect(wire.map((frame) => frame.type)).toEqual(["init", "audio", "end"]);
    const end = wire.at(-1);
    expect(end).toMatchObject({ type: "end", sampleIndex: BigInt(sampleCount), sampleCount: 0 });

    decoder = await createNodeFlacDecoder();
    const decoded: FlacPcmBlock[] = [];
    for (const frame of wire) {
      if (frame.type !== "end") {
        decoded.push(...decoder.decode(frame));
      }
    }
    if (end?.type !== "end") {
      throw new Error("missing FLAC end frame");
    }
    decoder.finish(end.sampleIndex);

    expect(decoded.reduce((sum, block) => sum + block.sampleCount, 0)).toBe(sampleCount);
    expect(Buffer.concat(decoded.map((block) => Buffer.from(block.pcm)))).toEqual(input);
  } finally {
    decoder?.close();
    await media.close();
  }
});

test("closes every FLAC resource after writer cleanup failure", async () => {
  const source: PcmSource = {
    nextFrame: async () => null,
    stop() {},
  };
  let peerCloses = 0;
  const pc = {
    localDescription: { sdp: "v=0" },
    dtlsTransports: [],
    createOffer: async () => ({ sdp: "v=0" }),
    setLocalDescription: async () => undefined,
    close: async () => {
      peerCloses += 1;
    },
  } as unknown as RTCPeerConnection;
  const failure = new Error("writer cleanup failed");
  const writer = {
    abort() {
      throw failure;
    },
  } as unknown as FlacDataChannelWriter;
  let encoderCloses = 0;
  const encoder = {
    close() {
      encoderCloses += 1;
    },
  } as unknown as FlacEncoder;
  let channelCloses = 0;
  const channel = {
    close() {
      channelCloses += 1;
    },
  } as unknown as RTCDataChannel;
  const media = new FlacClientMedia(source, pc, channel, writer, encoder);

  await expect(media.close()).rejects.toBe(failure);
  await expect(media.close()).rejects.toBe(failure);

  expect({ peerCloses, encoderCloses, channelCloses }).toEqual({ peerCloses: 1, encoderCloses: 1, channelCloses: 1 });
});
