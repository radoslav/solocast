/// <reference lib="dom" />
import { acquireCastAudio, stopTracks, type CastFailure } from "./devices.ts";
import type { BrowserCast } from "./cast.ts";
import { BROWSER_OPUS_FRAME_SIZES, type BrowserSignalingConnection } from "./page-socket.ts";
import { isLatencyProfileName, opusFrameMs, type LatencyProfileName } from "../../shared/latency-profile.ts";
import { CAST_LABEL_MAX } from "../../shared/constants.ts";

const noSystemAudioHint = "No system audio: enable Stereo Mix or install a loopback device";

function describeFailure(failure: CastFailure): string {
  if (failure.micDenied) {
    return "microphone access blocked — allow it to detect Stereo Mix/loopback inputs";
  }
  if (failure.failedLabel) {
    return `could not open "${failure.failedLabel}" — enable it in Sound settings > Recording`;
  }
  return `audio inputs: ${failure.inputs.join(", ") || "none"}`;
}

export function unsupportedOpusFrame(profile: unknown): string | undefined {
  if (!isLatencyProfileName(profile)) {
    return undefined;
  }
  const frameMs = opusFrameMs(profile);
  return BROWSER_OPUS_FRAME_SIZES.includes(frameMs) ? undefined : `${frameMs} ms opus frame not supported`;
}

export function opusErrorStatus(error: unknown, profile?: LatencyProfileName): string | undefined {
  if (!error || typeof error !== "object") {
    return undefined;
  }
  const value = error as { code?: unknown; profile?: unknown };
  if (value.code === "unsupported_profile") {
    return unsupportedOpusFrame(value.profile ?? profile);
  }
  if (value.code === "invalid_media") {
    const failedProfile = profile ?? value.profile;
    if (!isLatencyProfileName(failedProfile)) {
      return undefined;
    }
    const frameMs = opusFrameMs(failedProfile);
    return frameMs === 10 || frameMs === 5 ? `${frameMs} ms opus frame not supported` : undefined;
  }
  return undefined;
}

export interface CastFlowOptions {
  readonly pageCast: BrowserCast;
  readonly signaling: BrowserSignalingConnection;
  readonly castButton: HTMLButtonElement;
  readonly codecSelect: HTMLSelectElement;
  readonly showStatus: (label: string, mode: "loading" | "active" | "idle") => void;
  readonly showReadyStatus: () => void;
  readonly reportLine: (text: string) => void;
}

/**
 * UI-side cast state: one active/start request at a time, guarded by a
 * generation token so every asynchronous step can be superseded by a stop.
 * The protocol state machine itself stays in `CastSession`; `sendEos`
 * distinguishes a clean stop (waits for `finished`) from an abort.
 */
export class CastFlow {
  private stream: MediaStream | null = null;
  private mic: MediaStream | null = null;
  private castingFlag = false;
  private startingFlag = false;
  private castGen = 0;

  constructor(private readonly options: CastFlowOptions) {}

  get casting(): boolean {
    return this.castingFlag;
  }

  get starting(): boolean {
    return this.startingFlag;
  }

  /** Signaling closed: drop stream ownership and re-enable the codec picker. */
  release(): void {
    this.castingFlag = false;
    this.options.codecSelect.disabled = false;
    this.stopOwnedTracks();
  }

  /** Stop or finish. `sendEos` waits for `finished` (FLAC flush) before cleanup. */
  async stop(sendEos: boolean, label?: string): Promise<void> {
    const wasCasting = this.castingFlag;
    let status = label;
    const cast = this.options.castButton;
    const codec = this.options.codecSelect;
    this.castGen += 1;
    this.castingFlag = false;
    cast.disabled = true;
    codec.disabled = true;
    if (!this.startingFlag) {
      cast.textContent = label || "Cast";
    } else if (label) {
      cast.textContent = label;
    }
    try {
      if (sendEos && wasCasting) {
        // FLAC must flush its worklet, worker and DataChannel before tracks end.
        await this.options.pageCast.stop();
      } else {
        this.options.pageCast.abort();
      }
    } catch (err) {
      console.error(err);
      status ??= (err instanceof Error ? err.message : "Cast").slice(0, CAST_LABEL_MAX);
    } finally {
      this.stopOwnedTracks();
      cast.disabled = false;
      codec.disabled = false;
    }
    if (status && status !== "Cast") {
      this.options.showStatus(status, "idle");
    } else if (this.options.signaling.isOpen) {
      this.options.showReadyStatus();
    } else {
      this.options.showStatus("Disconnected", "idle");
    }
  }

  /** Button handler: stop while active, otherwise acquire audio and start. */
  async startFlow(): Promise<void> {
    const cast = this.options.castButton;
    const codec = this.options.codecSelect;
    const { signaling, pageCast } = this.options;
    if (this.castingFlag || this.startingFlag) {
      await this.stop(true);
      return;
    }
    if (!navigator.mediaDevices || (!navigator.mediaDevices.getUserMedia && !navigator.mediaDevices.getDisplayMedia)) {
      cast.textContent = "not supported";
      this.options.showStatus("not supported", "idle");
      return;
    }
    this.startingFlag = true;
    codec.disabled = true;
    cast.textContent = "Stop";
    this.options.showStatus("Connecting", "loading");
    const selectedCodec = codec.value === "flac" ? "flac" : "opus";
    const gen = ++this.castGen;
    let ownedStream: MediaStream | null = null;
    let ownedMic: MediaStream | null = null;
    try {
      const owned = await acquireCastAudio(() => gen === this.castGen);
      if (owned?.kind === "mic") {
        ownedMic = owned.media;
      } else if (owned?.kind === "stream") {
        ownedStream = owned.media;
      }
      const failure = owned && owned.kind === "none" ? owned : undefined;
      if (gen !== this.castGen) {
        stopTracks(ownedStream);
        stopTracks(ownedMic);
        return;
      }
      const media = ownedMic || ownedStream;
      const audioTrack = media?.getAudioTracks()[0];
      if (!audioTrack || !media) {
        stopTracks(ownedStream);
        stopTracks(ownedMic);
        if (gen === this.castGen) {
          if (failure) {
            this.options.reportLine(describeFailure(failure));
          }
          this.options.reportLine(noSystemAudioHint);
          await this.stop(false, "no system audio");
        }
        return;
      }
      if (ownedMic) {
        this.mic = ownedMic;
      } else {
        this.stream = ownedStream;
      }
      audioTrack.contentHint = "music";
      audioTrack.addEventListener("ended", () => {
        if (gen !== this.castGen) {
          return;
        }
        void this.stop(true);
      });
      const live = await signaling.open();
      const unsupported = selectedCodec === "opus" ? unsupportedOpusFrame(signaling.opusProfile) : undefined;
      if (unsupported) {
        throw Object.assign(new Error(unsupported), { code: "unsupported_profile", profile: signaling.opusProfile });
      }
      if (!signaling.acceptedCodecs.includes(selectedCodec)) {
        throw new Error(`codec not accepted: ${selectedCodec}`);
      }
      if (gen !== this.castGen) {
        stopTracks(media);
        return;
      }
      await pageCast.start({ track: audioTrack, stream: media, socket: live, codec: selectedCodec, opusProfile: signaling.opusProfile });
      if (gen !== this.castGen) {
        pageCast.abort();
        return;
      }
      this.castingFlag = true;
      cast.textContent = "Stop";
      this.options.showStatus("Cast", "active");
    } catch (err) {
      console.error(err);
      if (gen !== this.castGen) {
        pageCast.abort();
        return;
      }
      const message = opusErrorStatus(err, selectedCodec === "opus" ? signaling.opusProfile : undefined) ?? (err instanceof Error ? err.message : "Cast");
      await this.stop(false, message.slice(0, CAST_LABEL_MAX));
    } finally {
      this.startingFlag = false;
      if (!this.castingFlag && cast.textContent === "Stop") {
        cast.textContent = "Cast";
      }
    }
  }

  private stopOwnedTracks(): void {
    stopTracks(this.stream);
    this.stream = null;
    stopTracks(this.mic);
    this.mic = null;
  }
}