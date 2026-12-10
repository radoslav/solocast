import { MediaStreamTrack, type RTCPeerConnection, type RTCRtpTransceiver } from "werift";
import { createOpusCodec, type OpusCodec } from "../shared/opus.ts";
import { clockFromSender, createAudioPeer, writeOpusFrame, type OpusSendClock } from "../shared/peer.ts";
import { sleep } from "../shared/sleep.ts";
import type { CastPeer } from "../shared/cast-session.ts";
import { createNodeCastPeer } from "./node-cast-peer.ts";
import type { ClientMedia, LastRtp } from "./media.ts";
import type { PcmSource } from "./wav.ts";
import { BYTES_PER_SAMPLE_FRAME } from "../shared/constants.ts";
import { DEFAULT_LATENCY_PROFILE, type LatencyProfile } from "../shared/latency-profile.ts";
import { opusFmtpForProfile } from "../shared/sdp-profile.ts";
import type { LatencyTelemetry } from "../shared/latency.ts";

export class OpusClientMedia implements ClientMedia {
  readonly codec = "opus" as const;
  readonly pc: RTCPeerConnection;
  readonly peer: CastPeer;
  private readonly source: PcmSource;
  private readonly track: MediaStreamTrack;
  private readonly transceiver: RTCRtpTransceiver;
  private readonly encoder: OpusCodec;
  private readonly profile: LatencyProfile;
  private readonly telemetry: LatencyTelemetry | undefined;
  private clock: OpusSendClock | undefined;
  private last: LastRtp | undefined;
  private pcmFrames = 0;
  private wrote = false;
  private closed = false;
  private closePromise: Promise<void> | undefined;

  constructor(source: PcmSource, pc: RTCPeerConnection, track: MediaStreamTrack, transceiver: RTCRtpTransceiver, encoder: OpusCodec, profile: LatencyProfile, telemetry?: LatencyTelemetry, readonly nack = true) {
    this.source = source;
    this.pc = pc;
    this.track = track;
    this.transceiver = transceiver;
    this.encoder = encoder;
    this.profile = profile;
    this.telemetry = telemetry;
    this.peer = createNodeCastPeer({
      pc,
      stopSending: () => this.source.stop(),
      close: () => {
        void this.close().catch(() => undefined);
      },
      opusProfile: profile.name,
      nack,
    });
  }

  async sendPcm(frame: Buffer): Promise<void> {
    if (this.closed) {
      return;
    }
    const frameBytes = this.profile.frameSamples * BYTES_PER_SAMPLE_FRAME;
    if (frame.length > frameBytes || frame.length % BYTES_PER_SAMPLE_FRAME !== 0) {
      throw new RangeError(`Opus PCM input must be at most ${frameBytes} bytes and a multiple of 4 (s16le stereo)`);
    }
    // Keep every Opus packet at the selected frame size: a short EOF tail is padded locally.
    const pcm = frame.length === frameBytes
      ? frame
      : Buffer.concat([frame, Buffer.alloc(frameBytes - frame.length)]);
    this.clock ??= clockFromSender(this.transceiver.sender, this.profile.frameMs);
    const sampleIndex = this.pcmFrames * this.profile.frameSamples;
    const packet = this.encoder.encode(pcm);
    this.telemetry?.mark("encode", { sampleIndex, value: packet.length });
    writeOpusFrame(this.track, this.clock, packet);
    this.wrote = true;
    this.last = {
      seq: (this.clock.sequenceNumber - 1) & 0xffff,
      timestamp: (this.clock.timestamp - this.clock.ticks) >>> 0,
    };
    this.telemetry?.mark("rtp.send", { seq: this.last.seq, sampleIndex, value: packet.length });
    this.pcmFrames += 1;
  }

  skipDroppedFrames(count: number): void {
    if (!Number.isSafeInteger(count) || count < 0) {
      throw new RangeError("dropped Opus frame count must be a non-negative integer");
    }
    if (count === 0 || this.closed) {
      return;
    }
    this.telemetry?.mark("drop", {
      sampleIndex: this.pcmFrames * this.profile.frameSamples,
      value: count,
      detail: "capture",
    });
    this.pcmFrames += count;
    if (!this.clock) {
      return;
    }
    // A timestamp gap resynchronizes the receiver; dropped capture did not consume RTP sequence numbers.
    this.clock.timestamp = (this.clock.timestamp + count * this.clock.ticks) >>> 0;
  }

  lastRtp(): LastRtp | undefined {
    return this.last;
  }

  close(): Promise<void> {
    this.closePromise ??= (async () => {
      if (this.closed) {
        return;
      }
      this.closed = true;
      if (this.wrote) {
        await sleep(0);
      }
      let failure: unknown;
      try {
        this.encoder.delete();
      } catch (err) {
        failure = err;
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
}

export async function createOpusClientMedia(
  source: PcmSource,
  onPeerCreated?: (pc: RTCPeerConnection) => void,
  nack = true,
  telemetry?: LatencyTelemetry,
  profile: LatencyProfile = DEFAULT_LATENCY_PROFILE,
): Promise<ClientMedia> {
  const pc = createAudioPeer(opusFmtpForProfile(profile.name), { nack: nack && profile.nack !== null });
  const track = new MediaStreamTrack({ kind: "audio" });
  const transceiver = pc.addTransceiver(track, { direction: "sendonly" });
  onPeerCreated?.(pc);
  const encoder = await createOpusCodec({ frameSamples: profile.frameSamples, fec: profile.fecAllowed }).catch(async (err) => {
    await pc.close().catch(() => undefined);
    throw err;
  });
  return new OpusClientMedia(source, pc, track, transceiver, encoder, profile, telemetry, nack);
}
