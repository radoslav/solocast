import { FLAC_CHANNEL_LABEL, FLAC_CHANNEL_PROTOCOL } from "../shared/constants.ts";
import { createFlacDataChannelWriter, type FlacDataChannelWriter } from "../shared/data-channel.ts";
import { createNodeFlacEncoder } from "../shared/flac-node.ts";
import type { FlacEncoder } from "../shared/flac-codec.ts";
import type { RTCDataChannel, RTCPeerConnection } from "werift";
import { createDataPeer } from "../shared/peer.ts";
import type { CastPeer } from "../shared/cast-session.ts";
import { createNodeCastPeer } from "./node-cast-peer.ts";
import type { ClientMedia } from "./media.ts";
import type { PcmSource } from "./wav.ts";

export class FlacClientMedia implements ClientMedia {
  readonly codec = "flac" as const;
  readonly pc: RTCPeerConnection;
  readonly peer: CastPeer;
  readonly finalize = async (): Promise<void> => {
    await this.init();
    for (const block of this.encoder.finish()) {
      await this.writer.send(block);
    }
    await this.writer.finish(this.encoder.sampleIndex);
  };

  private readonly source: PcmSource;
  private readonly channel: RTCDataChannel;
  private readonly writer: FlacDataChannelWriter;
  private readonly encoder: FlacEncoder;
  private initialized = false;
  private closed = false;
  private closePromise: Promise<void> | undefined;

  constructor(source: PcmSource, pc: RTCPeerConnection, channel: RTCDataChannel, writer: FlacDataChannelWriter, encoder: FlacEncoder) {
    this.source = source;
    this.pc = pc;
    this.channel = channel;
    this.writer = writer;
    this.encoder = encoder;
    this.peer = createNodeCastPeer({
      pc,
      channel,
      stopSending: () => this.source.stop(),
      close: () => {
        void this.close().catch(() => undefined);
      },
    });
  }

  async sendPcm(frame: Buffer): Promise<void> {
    if (this.closed) {
      return;
    }
    await this.init();
    for (const block of this.encoder.encode(frame)) {
      await this.writer.send(block);
    }
  }

  lastRtp(): undefined {
    return undefined;
  }

  close(): Promise<void> {
    this.closePromise ??= (async () => {
      if (this.closed) {
        return;
      }
      this.closed = true;
      let failure: unknown;
      for (const cleanup of [() => this.writer.abort(), () => this.encoder.close(), () => this.channel.close()]) {
        try {
          cleanup();
        } catch (err) {
          failure ??= err;
        }
      }
      try {
        await this.pc.close();
      } catch (err) {
        failure ??= err;
      }
      if (failure !== undefined) {
        throw failure;
      }
    })();
    return this.closePromise;
  }

  private async init(): Promise<void> {
    if (!this.initialized) {
      this.initialized = true;
      await this.writer.send(this.encoder.init);
    }
  }
}

export async function createFlacClientMedia(source: PcmSource, onPeerCreated?: (pc: RTCPeerConnection) => void): Promise<ClientMedia> {
  const pc = createDataPeer();
  const channel = pc.createDataChannel(FLAC_CHANNEL_LABEL, {
    ordered: true,
    protocol: FLAC_CHANNEL_PROTOCOL,
  });
  onPeerCreated?.(pc);
  const writer = createFlacDataChannelWriter({
    channel,
    mapData: (bytes) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
  });
  const encoder = await createNodeFlacEncoder().catch(async (err) => {
    writer.abort();
    channel.close();
    await pc.close().catch(() => undefined);
    throw err;
  });
  return new FlacClientMedia(source, pc, channel, writer, encoder);
}
