import type { CastPeer, CastTimers } from "../../shared/cast-session.ts";
import { ICE_GATHER_TIMEOUT_MS } from "../../shared/constants.ts";
import { waitDataChannelOpen, type DataChannelLike } from "../../shared/data-channel.ts";
import type { CodecName } from "../../shared/messages.ts";
import type { LatencyProfileName } from "../../shared/latency-profile.ts";
import { stopTracks } from "./devices.ts";
import { tuneOpus } from "./tune-opus.ts";

export type BrowserPeer = {
  addTransceiver(track: unknown, init: { direction: string; streams?: unknown[] }): unknown;
  createDataChannel?(label: string, init: { ordered: boolean; protocol: string }): DataChannelLike;
  createOffer(): Promise<{ sdp?: string }>;
  setLocalDescription(desc: { type?: string; sdp?: string }): Promise<void>;
  localDescription: { sdp?: string } | null;
  setRemoteDescription(desc: { type: string; sdp: string }): Promise<void>;
  connectionState: string;
  iceGatheringState: string;
  signalingState: string;
  addEventListener(type: string, fn: (event?: { candidate?: unknown }) => void): void;
  removeEventListener(type: string, fn: (event?: { candidate?: unknown }) => void): void;
  getSenders(): Array<{
    getParameters?: () => { encodings?: Array<{ maxBitrate?: number }> };
    setParameters?: (params: { encodings?: Array<{ maxBitrate?: number }> }) => Promise<void>;
  }>;
  close(): void;
};

export interface BrowserCastPeerOptions {
  readonly peer: BrowserPeer;
  readonly codec: CodecName;
  readonly opusProfile?: LatencyProfileName;
  readonly stream: object;
  readonly channel?: DataChannelLike;
  readonly timers: CastTimers;
  readonly prepareCapture?: () => Promise<void> | undefined;
  readonly close: () => void;
}

export class BrowserCastPeer implements CastPeer {
  private readonly options: BrowserCastPeerOptions;

  constructor(options: BrowserCastPeerOptions) {
    this.options = options;
  }

  async gatherOffer(): Promise<string> {
    const { peer, codec, timers } = this.options;
    const offer = await peer.createOffer();
    const sdp = codec === "opus" ? tuneOpus(offer.sdp ?? "", this.options.opusProfile) : offer.sdp ?? "";
    await peer.setLocalDescription({ type: "offer", sdp });
    await waitIce(peer, timers);
    if (codec === "flac") {
      await this.options.prepareCapture?.();
    }
    const localSdp = peer.localDescription?.sdp;
    if (!localSdp) {
      throw new Error("missing local offer");
    }
    return localSdp;
  }

  setAnswer(sdp: string): Promise<void> {
    return this.options.peer.setRemoteDescription({ type: "answer", sdp });
  }

  async waitConnected(timeoutMs: number): Promise<void> {
    await waitConnected(this.options.peer, timeoutMs, this.options.timers);
    if (this.options.channel) {
      await waitDataChannelOpen(this.options.channel, timeoutMs);
    }
  }

  stopSending(): void {
    if (this.options.codec === "opus") {
      stopTracks(this.options.stream);
    }
  }

  close(): void {
    this.options.close();
  }
}

export async function limitBrowserBitrate(peer: BrowserPeer): Promise<void> {
  const sender = peer.getSenders()[0];
  if (!sender?.getParameters || !sender.setParameters) {
    return;
  }
  try {
    const params = sender.getParameters();
    const encodings = params.encodings?.length ? params.encodings : [{}];
    const first = encodings[0] ?? {};
    first.maxBitrate = 128000;
    encodings[0] = first;
    params.encodings = encodings;
    await sender.setParameters(params);
  } catch {
    return;
  }
}

function waitIce(peer: BrowserPeer, timers: CastTimers): Promise<void> {
  function closed(): boolean {
    return peer.connectionState === "closed" || peer.signalingState === "closed";
  }
  if (peer.iceGatheringState === "complete" || closed()) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let completed = false;
    const timer = timers.setTimeout(done, ICE_GATHER_TIMEOUT_MS);
    function done(): void {
      if (completed) {
        return;
      }
      completed = true;
      timers.clearTimeout(timer);
      peer.removeEventListener("icegatheringstatechange", onState);
      peer.removeEventListener("icecandidate", onCand);
      peer.removeEventListener("connectionstatechange", onConn);
      peer.removeEventListener("signalingstatechange", onSignal);
      resolve();
    }
    function onState(): void {
      if (peer.iceGatheringState === "complete") {
        done();
      }
    }
    function onCand(event?: { candidate?: unknown }): void {
      if (!event?.candidate) {
        done();
      }
    }
    function onConn(): void {
      if (closed()) {
        done();
      }
    }
    function onSignal(): void {
      if (closed()) {
        done();
      }
    }
    peer.addEventListener("icegatheringstatechange", onState);
    peer.addEventListener("icecandidate", onCand);
    peer.addEventListener("connectionstatechange", onConn);
    peer.addEventListener("signalingstatechange", onSignal);
    if (peer.iceGatheringState === "complete" || closed()) {
      done();
    }
  });
}

function waitConnected(peer: BrowserPeer, timeoutMs: number, timers: CastTimers): Promise<void> {
  if (peer.connectionState === "connected" || peer.connectionState === "completed") {
    return Promise.resolve();
  }
  if (peer.connectionState === "failed" || peer.connectionState === "closed") {
    return Promise.reject(new Error(peer.connectionState));
  }
  return new Promise((resolve, reject) => {
    const timer = timers.setTimeout(() => {
      peer.removeEventListener("connectionstatechange", onState);
      reject(new Error("timeout"));
    }, timeoutMs);
    function onState(): void {
      if (peer.connectionState === "connected" || peer.connectionState === "completed") {
        timers.clearTimeout(timer);
        peer.removeEventListener("connectionstatechange", onState);
        resolve();
      } else if (peer.connectionState === "failed" || peer.connectionState === "closed") {
        timers.clearTimeout(timer);
        peer.removeEventListener("connectionstatechange", onState);
        reject(new Error(peer.connectionState));
      }
    }
    peer.addEventListener("connectionstatechange", onState);
  });
}
