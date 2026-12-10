import type { RTCPeerConnection, RTCRtpReceiver } from "werift";
import { OpusRtpPayload, RtcpTransportLayerFeedback, type RtpPacket } from "werift";
import { NackManager } from "./audio-nack.ts";
import { BYTES_PER_SAMPLE_FRAME, EOS_POLL_INTERVAL_MS, EOS_WAIT_MS, FRAME_CHANNELS, PLAYBACK_WRITE_TIMEOUT_MS, SAMPLE_RATE } from "../shared/constants.ts";
import { DEFAULT_LATENCY_PROFILE, type LatencyProfile } from "../shared/latency-profile.ts";
import type { LatencyTelemetry } from "../shared/latency.ts";
import { createOpusCodec, opusPacketFrameMs, type OpusCodec } from "../shared/opus.ts";
import { applyOpusFmtp, waitConnected } from "../shared/peer.ts";
import { opusFmtpForProfile, validateAnswerSdp, type SdpProfile } from "../shared/sdp-profile.ts";
import { SignalError } from "../shared/errors.ts";
import { createRtpWatchdog, type RtpWatchdog } from "./rtp-watchdog.ts";
import type { EosMessage } from "../shared/messages.ts";
import { disposePlayback, reportMediaError, type MediaSession } from "./media.ts";
import { DecoderResetController, type EarlyPacket } from "./decoder-reset.ts";
import { IceRttSampler } from "./rtt-sampler.ts";
import type { PcmBlock } from "../shared/media.ts";
import { createPcmPlayer, OPUS_DRIFT_CONTROL, type PcmPlayer } from "./playout.ts";
import { createPaplayPlayback, type Playback, type PlaybackFactory } from "./playback.ts";
import { ReorderBuffer, type ReorderEvent } from "./reorder.ts";
import { createRtpSampleClock, type RtpSampleClock } from "./sample-clock.ts";
import { sleep } from "../shared/sleep.ts";
import { installUdpErrorHandlers } from "../shared/udp-errors.ts";
import type { LatencyDiagnostics } from "./latency-diagnostics.ts";

export interface OpusMediaOptions {
  pc: RTCPeerConnection;
  profile?: SdpProfile;
  createPlayback?: PlaybackFactory;
  createCodec?: () => Promise<OpusCodec>;
  targetMs?: number;
  latency?: LatencyProfile;
  telemetry?: LatencyTelemetry;
  diagnostics?: LatencyDiagnostics;
  /** Deterministic RTT source for tests; production samples ICE candidate-pair stats. */
  getRttMs?: () => number | undefined;
  /** Allows focused tests to use synthetic PCM payloads; production validates Opus TOC. */
  validateToc?: boolean;
}

export class OpusMedia implements MediaSession {
  readonly codec = "opus" as const;
  onEnd?: () => void;
  onError?: (err: Error) => void;

  private readonly pc: RTCPeerConnection;
  private readonly profile: SdpProfile;
  private readonly createPlayback: PlaybackFactory;
  private readonly createCodec: () => Promise<OpusCodec>;
  private readonly targetMs: number;
  private readonly latency: LatencyProfile;
  private readonly telemetry: LatencyTelemetry | undefined;
  private readonly diagnostics: LatencyDiagnostics | undefined;
  private readonly reorder: ReorderBuffer;
  private readonly sampleClock: RtpSampleClock = createRtpSampleClock();
  private readonly early: EarlyPacket[] = [];
  private readonly payloadType: number;
  private readonly watchdog: RtpWatchdog;
  private readonly iceSubscription: { unSubscribe(): void } | undefined;
  private rtpSubscription: { unSubscribe(): void } | undefined;
  private readonly timer: ReturnType<typeof setInterval>;
  private player: PcmPlayer | undefined;
  private playback: Playback | undefined;
  private codecImpl: OpusCodec | undefined;
  private prepared: Promise<void>;
  private preparedReady = false;
  private accepting = true;
  private active = false;
  private closed = false;
  private finishPromise: Promise<void> | undefined;
  private negotiatedNack: boolean;
  private activeSsrc: number | undefined;
  private rebaseOnNextEvent = false;
  private readonly decoderResetController: DecoderResetController;
  private receiver: RTCRtpReceiver | undefined;
  private nack: NackManager | undefined;
  private readonly getRttMs: () => number | undefined;
  private readonly validateToc: boolean;
  private readonly rttSampler: IceRttSampler;
  private readonly unresolvedGapSequences: Set<number> | undefined;

  constructor(options: OpusMediaOptions) {
    this.pc = options.pc;
    this.latency = options.latency ?? DEFAULT_LATENCY_PROFILE;
    this.profile = options.profile ?? { codec: "opus", sdp: "", direction: "sendonly", payloadType: 111, nack: false, fec: false, opusProfile: this.latency.name };
    this.diagnostics = options.diagnostics;
    this.telemetry = this.diagnostics?.telemetry ?? options.telemetry;
    this.unresolvedGapSequences = this.telemetry?.enabled ? new Set() : undefined;
    this.reorder = new ReorderBuffer(undefined, this.latency.reorderWindowMs, this.latency.frameSamples);
    this.createPlayback = options.createPlayback ?? createPaplayPlayback;
    this.createCodec = options.createCodec ?? (() => createOpusCodec({ frameSamples: this.latency.frameSamples, fec: this.latency.fecAllowed }));
    this.validateToc = options.validateToc ?? true;
    this.targetMs = options.targetMs ?? this.latency.prebufferMs;
    this.negotiatedNack = this.profile.nack && this.latency.nack !== null;
    this.payloadType = this.profile.payloadType ?? 111;
    this.rttSampler = new IceRttSampler({ getStats: () => this.pc.getStats(), isClosed: () => this.closed });
    this.getRttMs = options.getRttMs ?? (() => this.rttSampler.getRttMs());
    this.decoderResetController = new DecoderResetController({
      createCodec: () => this.createCodec(),
      swapCodec: (codec) => {
        const previous = this.codecImpl;
        this.codecImpl = codec;
        previous?.delete();
      },
      deliver: (item) => {
        if (this.nack?.resolve(item.seq)) {
          this.telemetry?.mark("nack.recovery", { ssrc: this.activeSsrc, seq: item.seq });
        }
        this.receive(item.seq, item.timestamp, item.payload);
      },
      queueLimit: () => this.earlyLimit(),
      isClosed: () => this.closed,
      isAccepting: () => this.accepting,
      onOverflow: () => this.telemetry?.mark("drop", { value: this.latency.frameMs, detail: "decoder reset" }),
      onFailure: (err) => {
        this.accepting = false;
        this.report(err);
      },
    });
    this.watchdog = createRtpWatchdog({ onError: (err) => this.report(err), idleTimeoutMs: this.latency.rtpIdleTimeoutMs });
    this.iceSubscription = this.pc.connectionStateChange?.subscribe((state) => {
      if (!this.closed) {
        this.watchdog.onIceState(state, performance.now());
      }
    });
    this.prepared = this.prepare();
    void this.prepared.catch((err) => {
      this.onError?.(err instanceof Error ? err : new Error(String(err)));
    });
    this.timer = setInterval(() => this.onSchedulerTick(), this.latency.nackSchedulerMs);
    this.pc.ontrack = (event) => {
      if (this.closed) {
        return;
      }
      const receiver = event.transceiver?.receiver;
      if (this.receiver !== receiver) {
        this.nack?.close();
        this.nack = undefined;
        this.receiver = receiver;
      }
      this.rtpSubscription?.unSubscribe();
      this.rtpSubscription = event.track.onReceiveRtp.subscribe((packet: RtpPacket) => {
        this.onPacket(packet);
      });
      this.ensureNack();
    };
  }

  async negotiate(sdp: string): Promise<string> {
    await this.prepared;
    if (this.closed) {
      throw new Error("media closed");
    }
    await this.pc.setRemoteDescription({ type: "offer", sdp });
    const answer = await this.pc.createAnswer();
    const local = {
      type: "answer" as const,
      sdp: applyOpusFmtp(answer.sdp, opusFmtpForProfile(this.latency.name, true), this.latency.frameMs),
    };
    validateAnswerSdp("opus", this.profile, local.sdp);
    await this.pc.setLocalDescription(local);
    const gatheredSdp = this.pc.localDescription?.sdp;
    if (!gatheredSdp) {
      throw new Error("missing local answer");
    }
    const answerSdp = applyOpusFmtp(gatheredSdp, opusFmtpForProfile(this.latency.name, true), this.latency.frameMs);
    const answerProfile = validateAnswerSdp("opus", this.profile, answerSdp, { requireHostCandidate: true });
    this.negotiatedNack = answerProfile.nack;
    this.diagnostics?.negotiation({
      nackNegotiated: answerProfile.nack,
      offerFec: this.profile.fec,
      answerFec: answerProfile.fec,
    });
    installUdpErrorHandlers(this.pc);
    return answerSdp;
  }

  async waitReady(timeoutMs: number): Promise<void> {
    await waitConnected(this.pc, timeoutMs);
  }

  activate(): void {
    if (this.closed || !this.player) {
      throw new Error("media is not prepared");
    }
    this.reorder.reset();
    this.nack?.reset();
    this.unresolvedGapSequences?.clear();
    this.early.length = 0;
    this.rebaseOnNextEvent = true;
    this.player.resync();
    this.active = true;
    this.ensureNack();
    this.player.activate();
    const now = performance.now();
    this.diagnostics?.start(now);
    this.watchdog.start(now);
    this.watchdog.onIceState(this.pc.connectionState, now);
  }

  finish(eos?: EosMessage): Promise<void> {
    this.finishPromise ??= this.finishMedia(eos);
    return this.finishPromise;
  }

  close(): void {
    this.dispose(false);
  }

  abort(_reason?: string): void {
    this.dispose(true);
  }

  private onSchedulerTick(): void {
    if (!this.preparedReady || !this.accepting) {
      return;
    }
    try {
      const at = performance.now();
      const playoutDeadline = this.player?.playoutDeadline;
      const observeGaps = this.telemetry?.enabled === true;
      const missing = observeGaps || this.nack !== undefined ? this.reorder.missing() : null;
      if (observeGaps) {
        this.trackGap(missing);
      }
      const events = this.reorder.tick(at, playoutDeadline);
      this.emit(events);
      const nackStateChanged = this.nack !== undefined && events.length > 0;
      const nackMissing = nackStateChanged ? this.reorder.missing() : missing;
      const nackDeadline = nackStateChanged ? this.player?.playoutDeadline : playoutDeadline;
      this.nack?.evaluate(nackMissing, this.activeSsrc, at, nackDeadline, this.getRttMs());
      this.watchdog.tick(at);
      if (this.active) {
        this.diagnostics?.tick(at, this.watchdog.rtpIdleMs(at));
      }
    } catch (err) {
      this.report(err);
    }
  }

  private onPacket(packet: RtpPacket): void {
    if (!this.accepting || this.closed) {
      return;
    }
    if (packet.header.payloadType !== this.payloadType) {
      return;
    }
    this.telemetry?.mark("rtp.receive", { ssrc: packet.header.ssrc, seq: packet.header.sequenceNumber });
    const payload = Buffer.from(OpusRtpPayload.deSerialize(packet.payload).payload);
    if (payload.length === 0) {
      this.watchdog.onRtp(performance.now());
      return;
    }
    if (this.validateToc && opusPacketFrameMs(payload) !== this.latency.frameMs) {
      this.report(new SignalError("invalid_media", `Opus TOC frame duration must be ${this.latency.frameMs} ms`));
      return;
    }
    const ssrc = packet.header.ssrc;
    if (this.activeSsrc !== undefined && this.activeSsrc !== ssrc) {
      this.onSsrcChange();
    }
    this.activeSsrc = ssrc;
    this.unresolvedGapSequences?.delete(packet.header.sequenceNumber);
    this.watchdog.onRtp(performance.now());
    const item = { seq: packet.header.sequenceNumber, timestamp: packet.header.timestamp, payload };
    if (this.decoderResetController.busy) {
      this.decoderResetController.queuePacket(item);
      return;
    }
    if (this.nack?.resolve(packet.header.sequenceNumber)) {
      this.telemetry?.mark("nack.recovery", { ssrc, seq: packet.header.sequenceNumber });
    }
    if (!this.preparedReady) {
      if (this.early.length < this.earlyLimit()) {
        this.early.push(item);
      }
      return;
    }
    this.receive(item.seq, item.timestamp, item.payload);
  }

  private onSsrcChange(): void {
    this.reorder.reset();
    this.nack?.reset();
    this.unresolvedGapSequences?.clear();
    this.early.length = 0;
    this.decoderResetController.clear();
    this.player?.resync(0);
    this.rebaseOnNextEvent = true;
    if (this.preparedReady && this.codecImpl) {
      this.decoderResetController.request();
    }
  }

  private async prepare(): Promise<void> {
    this.playback = await this.createPlayback({ latencyMs: this.latency.playbackLatencyMs });
    if (this.closed) {
      this.playback.abort();
      return;
    }
    this.codecImpl = await this.createCodec();
    if (this.closed) {
      this.codecImpl.delete();
      this.playback.abort();
      return;
    }
    this.player = createPcmPlayer({
      playback: this.playback,
      targetMs: this.targetMs,
      maxBufferMs: this.latency.maxBufferMs,
      writeTimeoutMs: PLAYBACK_WRITE_TIMEOUT_MS,
      telemetry: this.telemetry,
      driftControl: OPUS_DRIFT_CONTROL,
      onError: (err) => this.report(err),
    });
    this.preparedReady = true;
    for (const item of this.early.splice(0)) {
      this.receive(item.seq, item.timestamp, item.payload);
    }
  }

  private receive(seq: number, timestamp: number, payload: Buffer): void {
    if (!this.accepting || this.closed) {
      return;
    }
    try {
      this.emit(this.reorder.push(seq, timestamp, payload));
    } catch (err) {
      this.report(err);
    }
  }

  private trackGap(missing: ReturnType<ReorderBuffer["missing"]>): void {
    const unresolved = this.unresolvedGapSequences;
    if (missing === null || unresolved === undefined) {
      return;
    }
    const count = Math.min((missing.oldestSeq - missing.nextSeq) & 0xffff, 32);
    let added = 0;
    let firstAdded: number | undefined;
    for (let index = 0; index < count; index += 1) {
      const seq = (missing.nextSeq + index) & 0xffff;
      if (!unresolved.has(seq)) {
        unresolved.add(seq);
        added += 1;
        firstAdded ??= seq;
      }
    }
    if (added > 0) {
      this.telemetry?.mark("rtp.gap", { ssrc: this.activeSsrc, seq: firstAdded, value: added });
    }
  }

  private emit(events: ReorderEvent[]): void {
    for (const event of events) {
      if (event.kind === "resync") {
        this.unresolvedGapSequences?.clear();
      } else if (event.kind === "loss") {
        this.unresolvedGapSequences?.delete(event.seq);
      }
      this.telemetry?.mark("reorder.release", {
        seq: event.seq,
        detail: event.kind === "resync" ? `resync:${event.reason}` : event.kind,
      });
      if (event.kind === "resync") {
        this.sampleClock.resync(event.timestamp);
        this.rebaseOnNextEvent = false;
        continue;
      }
      if (this.rebaseOnNextEvent) {
        this.sampleClock.resync(event.timestamp);
        this.rebaseOnNextEvent = false;
      }
      const block = this.decodeEvent(event);
      if (block) {
        this.player?.enqueue(block);
        this.telemetry?.mark("enqueue", {
          sampleIndex: block.sampleIndex,
          queueMs: (this.player?.bufferedSamples ?? 0) * 1000 / SAMPLE_RATE,
        });
      }
    }
  }

  private decodeEvent(event: Exclude<ReorderEvent, { kind: "resync" }>): PcmBlock | undefined {
    if (!this.codecImpl || !this.accepting) {
      return undefined;
    }
    let pcm: Buffer;
    if (event.kind === "loss") {
      this.nack?.markLoss(event.seq);
      pcm = this.decodeLoss(event.seq, event.nextPayload);
    } else {
      if (event.payload.length === 0) {
        return undefined;
      }
      pcm = this.codecImpl.decode(event.payload);
    }
    if (pcm.length === 0 || pcm.length % (FRAME_CHANNELS * 2) !== 0) {
      throw new Error("invalid decoded PCM");
    }
    const sampleCount = pcm.length / (FRAME_CHANNELS * 2);
    const { sampleIndex, discontinuity } = this.sampleClock.sample(event.timestamp, sampleCount);
    if (event.kind === "media") {
      this.telemetry?.mark("decode", { seq: event.seq, sampleIndex });
    }
    return { sampleIndex, sampleCount, pcm, discontinuity };
  }

  private decodeLoss(seq: number, nextPayload?: Buffer): Buffer {
    const frameSamples = this.latency.frameSamples;
    const frameBytes = frameSamples * BYTES_PER_SAMPLE_FRAME;
    if (this.latency.fecAllowed && nextPayload && this.codecImpl?.hasFec?.(nextPayload)) {
      try {
        const recovered = this.codecImpl.decodeFec?.(nextPayload, frameSamples);
        if (recovered?.length === frameBytes) {
          this.telemetry?.mark("decode.fec", { seq });
          return recovered;
        }
      } catch {
        // Fall through to packet-loss concealment.
      }
    }
    try {
      const concealed = this.codecImpl?.decodeLoss?.(frameSamples);
      if (concealed?.length === frameBytes) {
        this.telemetry?.mark("decode.plc", { seq });
        return concealed;
      }
    } catch {
      // Fall through to one frame of silence.
    }
    this.telemetry?.mark("decode.plc", { seq, detail: "silence" });
    return Buffer.alloc(frameBytes);
  }

  private async finishMedia(eos?: EosMessage): Promise<void> {
    this.watchdog.stop();
    await this.prepared;
    await this.decoderResetController.wait();
    if (this.closed) {
      return;
    }
    if (eos?.lastSeq !== undefined) {
      const deadline = performance.now() + EOS_WAIT_MS;
      while (!this.reorder.covers(eos.lastSeq) && performance.now() < deadline && !this.closed) {
        await sleep(EOS_POLL_INTERVAL_MS);
      }
    } else {
      await sleep(EOS_WAIT_MS);
    }
    await this.decoderResetController.wait();
    if (this.closed) {
      return;
    }
    this.emit(this.reorder.flush(eos?.lastSeq !== undefined && eos.lastTimestamp !== undefined ? { seq: eos.lastSeq, timestamp: eos.lastTimestamp } : undefined));
    this.accepting = false;
    await this.player?.finish();
    this.dispose(false);
  }

  private ensureNack(): void {
    const nackProfile = this.latency.nack;
    if (!this.active || this.closed || !this.negotiatedNack || !this.receiver || !nackProfile) {
      return;
    }
    this.nack ??= new NackManager(this.receiver, {
      enabled: true,
      delayMs: nackProfile.delayFrames * this.latency.frameMs,
      retryMs: nackProfile.retryFrames * this.latency.frameMs,
      marginMs: nackProfile.marginFrames * this.latency.frameMs,
      frameMs: this.latency.frameMs,
      createFeedback: (nack) => {
        this.telemetry?.mark("nack.request", {
          ssrc: nack.mediaSourceSsrc,
          seq: nack.lost[0],
          value: nack.lost.length,
        });
        return new RtcpTransportLayerFeedback({ feedback: nack });
      },
    });
  }

  /** Bounded preparation buffer capacity, expressed in profile frames. */
  private earlyLimit(): number {
    return Math.max(1, Math.ceil(this.targetMs / this.latency.frameMs));
  }

  private report(err: unknown): void {
    reportMediaError(err, this.closed, this.onError, () => this.dispose(true));
  }

  private dispose(abort: boolean): void {
    if (this.closed) {
      return;
    }
    const diagnosticsAt = performance.now();
    const rtpIdleMs = this.watchdog.rtpIdleMs(diagnosticsAt);
    this.closed = true;
    this.accepting = false;
    this.active = false;
    this.decoderResetController.close();
    this.pc.ontrack = undefined;
    this.rtpSubscription?.unSubscribe();
    this.rtpSubscription = undefined;
    this.watchdog.stop();
    this.iceSubscription?.unSubscribe();
    this.nack?.close();
    clearInterval(this.timer);
    this.diagnostics?.close(diagnosticsAt, rtpIdleMs);
    disposePlayback(abort, this.player, this.playback);
    this.codecImpl?.delete();
    try {
      void this.pc.close().catch(() => undefined);
    } catch {
      // Idempotent best-effort peer cleanup.
    }
  }
}

export function createOpusMedia(options: OpusMediaOptions): OpusMedia {
  return new OpusMedia(options);
}
