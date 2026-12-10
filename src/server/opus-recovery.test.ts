import { expect, test } from "vitest";
import { runClient } from "../client/run.ts";
import { createOpusCodec } from "../shared/opus.ts";
import { createAudioPeer } from "../shared/peer.ts";
import { FRAME_BYTES } from "../shared/constants.ts";
import { dropNthRtp, fakeVolume, memorySinks, pcmSequence, pcmSource } from "../test/fixtures.ts";
import { createOpusMedia } from "./audio.ts";
import { startServer } from "./listen.ts";

function frames(count: number): Buffer[] {
  return pcmSequence(count, (frame, offset) => ((frame * 997 + offset * 13) % 50_000) - 25_000);
}

test("in-band Opus FEC recovers the previous frame when NACK is disabled", async () => {
  const { sinks, createPlayback } = memorySinks();
  let fecCalls = 0;
  const server = await startServer({
    bind: "127.0.0.1",
    port: 0,
    volume: fakeVolume(),
    createMedia: (codec, profile) => createOpusMedia({
      profile,
      pc: createAudioPeer(undefined, { nack: profile.nack }),
      createPlayback,
      createCodec: async () => {
        const codec = await createOpusCodec();
        const decodeFec = codec.decodeFec;
        if (decodeFec) {
          codec.decodeFec = (packet, frameSize) => {
            fecCalls += 1;
            return decodeFec(packet, frameSize);
          };
        }
        return codec;
      },
    }),
  });
  try {
    const result = await runClient({
      host: "127.0.0.1",
      port: server.port,
      source: pcmSource(frames(30)),
      codec: "opus",
      nack: false,
      onPeerCreated(pc) {
        const sender = pc.getTransceivers()[0]?.sender;
        if (!sender) {
          throw new Error("missing Opus sender");
        }
        const transport = sender.transport;
        dropNthRtp(transport, 6);
      },
    });
    expect(result).toMatchObject({ code: 0, reason: "eos", framesSent: 30 });
    expect(fecCalls).toBeGreaterThan(0);
  } finally {
    await server.stop();
  }
});
