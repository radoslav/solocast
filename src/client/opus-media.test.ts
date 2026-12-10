import { expect, test } from "vitest";
import type { MediaStreamTrack, RTCPeerConnection, RTCRtpTransceiver, RtpPacket } from "werift";
import { FRAME_BYTES, FRAME_SAMPLES } from "../shared/constants.ts";
import type { OpusCodec } from "../shared/opus.ts";
import { LatencyTelemetry } from "../shared/latency.ts";
import { DEFAULT_LATENCY_PROFILE, LATENCY_PROFILES, type LatencyProfile } from "../shared/latency-profile.ts";
import { OpusClientMedia } from "./opus-media.ts";
import type { PcmSource } from "./wav.ts";

function fixtureBytes(byteLength: number): Buffer {
  const bytes = Buffer.alloc(byteLength);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = (index * 17 + 3) & 0xff;
  }
  return bytes;
}

function fakeOpusMedia(telemetry?: LatencyTelemetry, profile: LatencyProfile = DEFAULT_LATENCY_PROFILE) {
  const encoded: Buffer[] = [];
  const rtp: RtpPacket[] = [];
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
  const track = {
    writeRtp(packet: RtpPacket) {
      rtp.push(packet);
    },
  } as unknown as MediaStreamTrack;
  const transceiver = {
    sender: {
      codec: { payloadType: 111, clockRate: 48_000, mimeType: "audio/opus" },
      ssrc: 1234,
    },
  } as unknown as RTCRtpTransceiver;
  const encoder: OpusCodec = {
    encode(pcm) {
      encoded.push(Buffer.from(pcm));
      return Buffer.from([encoded.length]);
    },
    decode: (packet) => packet,
    delete() {},
  };
  const media = new OpusClientMedia(source, pc, track, transceiver, encoder, profile, telemetry);
  return { media, encoded, rtp, pc, encoder };
}

test("preserves a full Opus frame and pads only its short sample-aligned tail", async () => {
  const { media, encoded, rtp } = fakeOpusMedia();
  const full = fixtureBytes(FRAME_BYTES);
  const tail = fixtureBytes(3 * 4);
  try {
    await media.sendPcm(full);
    await media.sendPcm(tail);

    expect(encoded).toHaveLength(2);
    expect(encoded[0]).toEqual(full);
    expect(encoded[1]).toHaveLength(FRAME_BYTES);
    expect(encoded[1]!.subarray(0, tail.length)).toEqual(tail);
    expect(encoded[1]!.subarray(tail.length)).toEqual(Buffer.alloc(FRAME_BYTES - tail.length));

    expect(rtp).toHaveLength(2);
    const first = rtp[0]!;
    const last = rtp[1]!;
    expect(first.payload).toEqual(Buffer.from([1]));
    expect(last.payload).toEqual(Buffer.from([2]));
    expect((last.header.sequenceNumber - first.header.sequenceNumber) & 0xffff).toBe(1);
    expect((last.header.timestamp - first.header.timestamp) >>> 0).toBe(FRAME_SAMPLES);
    expect(media.lastRtp()).toEqual({ seq: last.header.sequenceNumber, timestamp: last.header.timestamp });
  } finally {
    await media.close();
  }
});

test("uses the selected frame size for RTP timestamp steps", async () => {
  for (const profile of [LATENCY_PROFILES["10-140"], LATENCY_PROFILES["5-70"]]) {
    const { media, rtp } = fakeOpusMedia(undefined, profile);
    const frameBytes = profile.frameSamples * 4;
    try {
      await media.sendPcm(fixtureBytes(frameBytes));
      await media.sendPcm(fixtureBytes(frameBytes));
      const first = rtp[0]!;
      const second = rtp[1]!;
      expect((second.header.timestamp - first.header.timestamp) >>> 0).toBe(profile.frameSamples);
      expect((second.header.sequenceNumber - first.header.sequenceNumber) & 0xffff).toBe(1);
    } finally {
      await media.close();
    }
  }
});

test("rejects oversized and non-sample-aligned Opus input before encoding", async () => {
  const { media, encoded, rtp } = fakeOpusMedia();
  try {
    for (const byteLength of [1, 2, 3, FRAME_BYTES + 4]) {
      await expect(media.sendPcm(Buffer.alloc(byteLength))).rejects.toThrow(RangeError);
    }
    expect(encoded).toEqual([]);
    expect(rtp).toEqual([]);
    expect(media.lastRtp()).toBeUndefined();
  } finally {
    await media.close();
  }
});

test("ignores live capture drops before the RTP clock exists", async () => {
  const { media, rtp } = fakeOpusMedia();
  try {
    media.skipDroppedFrames(5);
    await media.sendPcm(fixtureBytes(FRAME_BYTES));
    await media.sendPcm(fixtureBytes(FRAME_BYTES));

    expect(rtp).toHaveLength(2);
    const first = rtp[0]!;
    const second = rtp[1]!;
    expect((second.header.sequenceNumber - first.header.sequenceNumber) & 0xffff).toBe(1);
    expect((second.header.timestamp - first.header.timestamp) >>> 0).toBe(FRAME_SAMPLES);
  } finally {
    await media.close();
  }
});

test("drops advance the RTP timestamp without consuming sequence numbers", async () => {
  const { media, rtp } = fakeOpusMedia();
  try {
    await media.sendPcm(fixtureBytes(FRAME_BYTES));
    const first = rtp[0]!;
    const lastBeforeDrop = media.lastRtp();
    media.skipDroppedFrames(3);

    expect(rtp).toHaveLength(1);
    expect(media.lastRtp()).toEqual(lastBeforeDrop);
    await media.sendPcm(fixtureBytes(FRAME_BYTES));

    expect(rtp).toHaveLength(2);
    const second = rtp[1]!;
    expect((second.header.sequenceNumber - first.header.sequenceNumber) & 0xffff).toBe(1);
    expect((second.header.timestamp - first.header.timestamp) >>> 0).toBe(4 * FRAME_SAMPLES);
    expect(media.lastRtp()).toEqual({ seq: second.header.sequenceNumber, timestamp: second.header.timestamp });
  } finally {
    await media.close();
  }
});

test("records encode, RTP send, and capture-drop telemetry on one sample timeline", async () => {
  const telemetry = new LatencyTelemetry({ enabled: true, now: () => 0 });
  const { media } = fakeOpusMedia(telemetry);
  try {
    await media.sendPcm(fixtureBytes(FRAME_BYTES));
    media.skipDroppedFrames(2);
    await media.sendPcm(fixtureBytes(FRAME_BYTES));

    expect(telemetry.snapshot().map((event) => event.event)).toEqual([
      "encode",
      "rtp.send",
      "drop",
      "encode",
      "rtp.send",
    ]);
    const events = telemetry.snapshot();
    expect(events[0]?.sampleIndex).toBe(0);
    expect(events[2]).toMatchObject({ sampleIndex: FRAME_SAMPLES, value: 2, detail: "capture" });
    expect(events[3]?.sampleIndex).toBe(3 * FRAME_SAMPLES);
    expect(events[4]?.sampleIndex).toBe(3 * FRAME_SAMPLES);
  } finally {
    await media.close();
  }
});

test("closes the peer after encoder cleanup failure and preserves the first error", async () => {
  const { media, pc, encoder } = fakeOpusMedia();
  const failure = new Error("encoder cleanup failed");
  let peerCloses = 0;
  encoder.delete = () => {
    throw failure;
  };
  pc.close = async () => {
    peerCloses += 1;
    throw new Error("peer cleanup failed");
  };

  await expect(media.close()).rejects.toBe(failure);
  await expect(media.close()).rejects.toBe(failure);

  expect(peerCloses).toBe(1);
});
