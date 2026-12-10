import type { RTCDataChannel, RTCPeerConnection } from "werift";
import { FLAC_CHANNEL_LABEL, FLAC_CHANNEL_PROTOCOL, FLAC_MAX_MESSAGE_BYTES, FLAC_PREBUFFER_MS } from "../shared/constants.ts";
import { waitDataChannelOpen } from "../shared/data-channel.ts";
import { decodeFlacFrame } from "../shared/flac-channel.ts";
import { createNodeFlacDecoder } from "../shared/flac-node.ts";
import type { FlacDecoder } from "../shared/flac-codec.ts";
import { createDataPeer, waitConnected } from "../shared/peer.ts";
import { installUdpErrorHandlers } from "../shared/udp-errors.ts";
import { validateAnswerSdp, type SdpProfile } from "../shared/sdp-profile.ts";
import { withTimeout } from "../shared/async.ts";
import { disposePlayback, reportMediaError, type MediaSession } from "./media.ts";
import { createPcmPlayer, type PcmPlayer } from "./playout.ts";
import { createPaplayPlayback, type Playback, type PlaybackFactory } from "./playback.ts";
import { installSctpGuards } from "./sctp-guard.ts";

const MAX_PENDING_MESSAGES = 128;
const MAX_PENDING_BYTES = 64 * FLAC_MAX_MESSAGE_BYTES;

export interface FlacMediaOptions {
  pc?: RTCPeerConnection;
  profile?: SdpProfile;
  createPlayback?: PlaybackFactory;
  createDecoder?: () => Promise<FlacDecoder>;
  targetMs?: number;
}

export class FlacMedia implements MediaSession {
  readonly codec = "flac" as const;
  onEnd?: () => void;
  onError?: (err: Error) => void;

  private readonly pc: RTCPeerConnection;
  private readonly profile: SdpProfile;
  private readonly createPlayback: PlaybackFactory;
  private readonly createDecoder: () => Promise<FlacDecoder>;
  private readonly targetMs: number;
  private readonly channelReady: Promise<RTCDataChannel>;
  private readonly dataChannelSubscription: { unSubscribe(): void };
  private readonly connectionSubscription: { unSubscribe(): void };
  private channelMessageSubscription: { unSubscribe(): void } | undefined;
  private removeSctpGuards: (() => void) | undefined;
  private channelResolve: ((channel: RTCDataChannel) => void) | undefined;
  private channel: RTCDataChannel | undefined;
  private player: PcmPlayer | undefined;
  private playback: Playback | undefined;
  private decoder: FlacDecoder | undefined;
  private initialized = false;
  private ended = false;
  private closed = false;
  private expected = 0n;
  private messages = Promise.resolve();
  private pendingMessages = 0;
  private pendingBytes = 0;
  private finishPromise: Promise<void> | undefined;
  private prepared: Promise<void>;
  private guardsInstalled = false;

  constructor(options: FlacMediaOptions = {}) {
    this.pc = options.pc ?? createDataPeer();
    this.profile = options.profile ?? { codec: "flac", sdp: "", direction: "sendrecv", nack: false, fec: false };
    this.createPlayback = options.createPlayback ?? createPaplayPlayback;
    this.createDecoder = options.createDecoder ?? createNodeFlacDecoder;
    this.targetMs = options.targetMs ?? FLAC_PREBUFFER_MS;
    this.channelReady = new Promise<RTCDataChannel>((resolve) => {
      this.channelResolve = resolve;
    });
    this.prepared = this.prepare();
    void this.prepared.catch((err) => this.report(err));
    this.dataChannelSubscription = this.pc.onDataChannel.subscribe((incoming) => {
      this.acceptChannel(incoming);
    });
    this.connectionSubscription = this.pc.connectionStateChange.subscribe((state) => {
      if (!this.closed && !this.ended && (state === "failed" || state === "closed")) {
        this.report(new Error(`WebRTC ${state}`));
      }
    });
  }

  async negotiate(sdp: string): Promise<string> {
    await this.prepared;
    if (this.closed) {
      throw new Error("media closed");
    }
    await this.pc.setRemoteDescription({ type: "offer", sdp });
    if (!this.guardsInstalled) {
      this.removeSctpGuards = installSctpGuards(this.pc, (err) => this.report(err));
      this.guardsInstalled = true;
    }
    const answer = await this.pc.createAnswer();
    validateAnswerSdp("flac", this.profile, answer.sdp);
    await this.pc.setLocalDescription(answer);
    const localSdp = this.pc.localDescription?.sdp;
    if (!localSdp) {
      throw new Error("missing local answer");
    }
    validateAnswerSdp("flac", this.profile, localSdp, { requireHostCandidate: true });
    installUdpErrorHandlers(this.pc);
    return localSdp;
  }

  async waitReady(timeoutMs: number): Promise<void> {
    await waitConnected(this.pc, timeoutMs);
    const selected = await withTimeout(this.channelReady, timeoutMs, "DataChannel wait timeout");
    await waitDataChannelOpen(selected, timeoutMs);
  }

  activate(): void {
    if (this.closed || !this.player) {
      throw new Error("media is not prepared");
    }
    this.player.activate();
  }

  finish(): Promise<void> {
    this.finishPromise ??= this.finishMedia();
    return this.finishPromise;
  }

  close(): void {
    this.dispose(false);
  }

  abort(_reason?: string): void {
    this.dispose(true);
  }

  private acceptChannel(incoming: RTCDataChannel): void {
    if (this.closed || this.channel) {
      incoming.close();
      return;
    }
    if (incoming.label !== FLAC_CHANNEL_LABEL || incoming.protocol !== FLAC_CHANNEL_PROTOCOL || !incoming.ordered || incoming.maxRetransmits != null || incoming.maxPacketLifeTime != null) {
      incoming.close();
      this.report(new Error("invalid FLAC DataChannel properties"));
      return;
    }
    this.channel = incoming;
    this.channelResolve?.(incoming);
    incoming.onclose = () => {
      if (!this.closed && !this.ended) {
        this.report(new Error("FLAC DataChannel closed"));
      }
    };
    incoming.onerror = (event) => {
      if (!this.closed && !this.ended) {
        const cause = event?.error ?? event;
        this.report(cause instanceof Error ? cause : new Error("FLAC DataChannel error"));
      }
    };
    this.channelMessageSubscription?.unSubscribe();
    this.channelMessageSubscription = incoming.onMessage.subscribe((data) => {
      if (this.closed || this.ended) {
        return;
      }
      const size = dataByteLength(data);
      if (this.pendingMessages >= MAX_PENDING_MESSAGES || this.pendingBytes + size > MAX_PENDING_BYTES) {
        this.report(new Error("FLAC pending input limit exceeded"));
        return;
      }
      this.pendingMessages += 1;
      this.pendingBytes += size;
      this.messages = this.messages.then(() => this.handle(data)).catch((err) => {
        this.report(err);
      }).finally(() => {
        this.pendingMessages -= 1;
        this.pendingBytes -= size;
      });
    });
  }

  private async prepare(): Promise<void> {
    this.playback = await this.createPlayback();
    if (this.closed) {
      this.playback.abort();
      return;
    }
    this.decoder = await this.createDecoder();
    if (this.closed) {
      this.decoder.close();
      this.playback.abort();
      return;
    }
    this.player = createPcmPlayer({
      playback: this.playback,
      targetMs: this.targetMs,
      overflow: "error",
      onError: (err) => this.report(err),
    });
  }

  private async handle(data: unknown): Promise<void> {
    await this.prepared;
    if (this.closed || this.ended || !this.decoder) {
      return;
    }
    const bytes = data instanceof Uint8Array ? data : data instanceof ArrayBuffer ? new Uint8Array(data) : undefined;
    if (!bytes) {
      throw new Error("FLAC signaling data must be binary");
    }
    const frame = decodeFlacFrame(bytes);
    if (frame.type === "init") {
      if (this.initialized || frame.sampleIndex !== 0n) {
        throw new Error("duplicate FLAC init");
      }
      this.decoder.decode(frame);
      this.initialized = true;
      return;
    }
    if (!this.initialized) {
      throw new Error("FLAC init is required");
    }
    if (frame.type === "audio") {
      if (frame.sampleIndex !== this.expected) {
        throw new Error(`non-contiguous FLAC sampleIndex ${frame.sampleIndex}; expected ${this.expected}`);
      }
      for (const block of this.decoder.decode(frame)) {
        this.player?.enqueue(block);
      }
      this.expected += BigInt(frame.sampleCount);
      return;
    }
    if (frame.sampleIndex !== this.expected) {
      throw new Error(`FLAC end index ${frame.sampleIndex}; expected ${this.expected}`);
    }
    this.decoder.finish(this.expected);
    this.ended = true;
    this.onEnd?.();
  }

  private async finishMedia(): Promise<void> {
    await this.prepared;
    await this.messages;
    if (this.closed) {
      return;
    }
    if (!this.ended) {
      throw new Error("missing FLAC end");
    }
    await this.player?.finish();
    this.dispose(false);
  }

  private report(err: unknown): void {
    reportMediaError(err, this.closed, this.onError, () => this.dispose(true));
  }

  private dispose(abort: boolean): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.dataChannelSubscription.unSubscribe();
    this.connectionSubscription.unSubscribe();
    this.channelMessageSubscription?.unSubscribe();
    this.channelMessageSubscription = undefined;
    this.removeSctpGuards?.();
    this.removeSctpGuards = undefined;
    if (this.channel) {
      this.channel.onclose = undefined;
      this.channel.onerror = undefined;
    }
    disposePlayback(abort, this.player, this.playback);
    this.decoder?.close();
    try {
      this.channel?.close();
      void this.pc.close().catch(() => undefined);
    } catch {
      // Idempotent peer cleanup.
    }
  }
}

export function createFlacMedia(options: FlacMediaOptions = {}): FlacMedia {
  return new FlacMedia(options);
}

function dataByteLength(data: unknown): number {
  if (typeof data === "string") {
    return Buffer.byteLength(data);
  }
  if (data instanceof Uint8Array || data instanceof ArrayBuffer) {
    return data.byteLength;
  }
  return 0;
}
