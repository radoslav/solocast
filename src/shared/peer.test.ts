import { MediaStreamTrack } from "werift";
import { expect, test } from "vitest";
import { OPUS_FMTP } from "./constants.ts";
import { advanceClock, applyOpusFmtp, buildOpusPacket, createAudioPeer, createSendClock, waitConnected } from "./peer.ts";
import type { RTCPeerConnection } from "werift";

test("SSRC and payload type come from the negotiated codec, and the timestamp steps by 960", () => {
  const clock = createSendClock(
    { payloadType: 111, clockRate: 48000, mimeType: "audio/OPUS" },
    42,
  );
  clock.sequenceNumber = 65535;
  clock.timestamp = 1000;
  const packet = buildOpusPacket(clock, Buffer.from([1, 2, 3]));
  expect(packet.header.payloadType).toBe(111);
  expect(packet.header.sequenceNumber).toBe(65535);
  expect(packet.header.timestamp).toBe(1000);
  expect(packet.header.ssrc).toBe(42);
  expect(packet.payload).toEqual(Buffer.from([1, 2, 3]));
  advanceClock(clock);
  expect(clock.sequenceNumber).toBe(0);
  expect(clock.timestamp).toBe(1960);
});

test("answer fmtp carries usedtx only when the answering peer asks for it", async () => {
  const offerPc = createAudioPeer();
  offerPc.addTransceiver(new MediaStreamTrack({ kind: "audio" }), { direction: "sendonly" });
  await offerPc.setLocalDescription(await offerPc.createOffer());
  const offer = offerPc.localDescription?.sdp ?? "";
  expect(offer).toContain(OPUS_FMTP);
  expect(offer).not.toContain("usedtx=");

  const plain = createAudioPeer();
  await plain.setRemoteDescription({ type: "offer", sdp: offer });
  await plain.setLocalDescription(await plain.createAnswer());
  const plainAnswer = plain.localDescription?.sdp ?? "";
  expect(plainAnswer).toContain(OPUS_FMTP);
  expect(plainAnswer).not.toContain("usedtx=");

  const answerFmtp = `${OPUS_FMTP};usedtx=0`;
  const quiet = createAudioPeer(answerFmtp);
  await quiet.setRemoteDescription({ type: "offer", sdp: offer });
  const created = await quiet.createAnswer();
  await quiet.setLocalDescription({
    type: "answer",
    sdp: applyOpusFmtp(created.sdp ?? "", answerFmtp),
  });
  const quietAnswer = quiet.localDescription?.sdp ?? "";
  expect(quietAnswer).toContain(answerFmtp);
  expect(quietAnswer).toContain("useinbandfec=1");

  await offerPc.close();
  await plain.close();
  await quiet.close();
});

test("Node Opus can advertise generic NACK", async () => {
  const pc = createAudioPeer(undefined, { nack: true });
  pc.addTransceiver(new MediaStreamTrack({ kind: "audio" }), { direction: "sendonly" });
  await pc.setLocalDescription(await pc.createOffer());
  expect(pc.localDescription?.sdp).toMatch(/a=rtcp-fb:\d+ nack/);
  await pc.close();
});

test("Opus marks only the first packet of the continuous talkspurt", () => {
  const clock = createSendClock({ payloadType: 111, clockRate: 48000, mimeType: "audio/opus" }, 7);
  expect(buildOpusPacket(clock, Buffer.from([0])).header.marker).toBe(true);
  advanceClock(clock);
  expect(buildOpusPacket(clock, Buffer.from([0])).header.marker).toBe(false);
  advanceClock(clock);
  expect(buildOpusPacket(clock, Buffer.from([0])).header.marker).toBe(false);
});

test("waitConnected accepts the completed ICE state", async () => {
  await waitConnected({ connectionState: "completed" } as unknown as RTCPeerConnection, 10);
});

test("refuses a non-opus codec", () => {
  expect(() =>
    createSendClock({ payloadType: 0, clockRate: 8000, mimeType: "audio/PCMU" }, 1),
  ).toThrow(/^opus was not negotiated$/);
});
