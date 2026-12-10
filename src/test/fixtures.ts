import { connect, type Socket } from "node:net";
import type { PcmSource } from "../client/wav.ts";
import type { CastTimers } from "../shared/cast-session.ts";
import { FRAME_BYTES, FRAME_SAMPLES, PCM_FORMAT, type OpusFrameSize } from "../shared/constants.ts";
import { LATENCY_PROFILES, type LatencyProfileName } from "../shared/latency-profile.ts";
import type { CodecName, HelloMessage, OfferMessage } from "../shared/messages.ts";
import { encodeMessage, parseMessage } from "../shared/protocol.ts";
import { sleep } from "../shared/sleep.ts";
import type { Volume } from "../server/volume.ts";
import { createMemoryPlayback, type MemoryPlayback } from "../server/playback.ts";
import type { RtpHeader } from "werift";

export const TEST_HOST_CANDIDATE = "a=candidate:0 1 udp 2113937151 192.0.2.10 50000 typ host generation 0 network-id 1";
export const TEST_FINGERPRINT = "a=fingerprint:sha-256 00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF";

export function testOfferSdp(codec: CodecName = "opus", frameMs: OpusFrameSize = 20): string {
  const common = [
    "v=0",
    "o=- 1 1 IN IP4 127.0.0.1",
    "s=-",
    "t=0 0",
    "a=group:BUNDLE 0",
    "a=msid-semantic: WMS",
  ];
  const security = [
    "a=ice-ufrag:test",
    "a=ice-pwd:test-password-123456",
    TEST_FINGERPRINT,
    "a=setup:actpass",
    "a=mid:0",
  ];
  const candidates = [
    TEST_HOST_CANDIDATE,
    "a=end-of-candidates",
  ];
  if (codec === "flac") {
    return [...common,
      "m=application 9 UDP/DTLS/SCTP webrtc-datachannel",
      "c=IN IP4 0.0.0.0",
      ...security,
      "a=sctpmap:5000 webrtc-datachannel 1024",
      "a=sctp-port:5000",
      "a=max-message-size:262144",
      ...candidates,
      "",
    ].join("\r\n");
  }
  return [...common,
    "m=audio 9 UDP/TLS/RTP/SAVPF 111",
    "c=IN IP4 0.0.0.0",
    "a=rtcp:9 IN IP4 0.0.0.0",
    ...security,
    "a=sendonly",
    "a=rtcp-mux",
    `a=ptime:${frameMs}`,
    "a=rtpmap:111 opus/48000/2",
    "a=rtcp-fb:111 transport-cc",
    `a=fmtp:111 minptime=${Math.min(frameMs, 10)};stereo=1;sprop-stereo=1;usedtx=0;maxplaybackrate=48000`,
    ...candidates,
    "",
  ].join("\r\n");
}

export function testAnswerSdp(codec: CodecName = "opus", frameMs: OpusFrameSize = 20): string {
  return testOfferSdp(codec, frameMs).replace("a=sendonly", "a=recvonly");
}

export function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  void promise.catch(() => undefined);
  return { promise, resolve, reject };
}

export async function flush(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

export function fakeTimers() {
  let next = 1;
  const pending: { id: number; ms: number; fn: () => void }[] = [];
  const timers: CastTimers = {
    setTimeout(fn, ms) {
      const id = next++;
      pending.push({ id, ms, fn });
      return id;
    },
    clearTimeout(id) {
      const index = pending.findIndex((item) => item.id === id);
      if (index >= 0) {
        pending.splice(index, 1);
      }
    },
  };
  return {
    timers,
    pending,
    fire(ms: number) {
      for (const item of [...pending]) {
        if (item.ms !== ms) {
          continue;
        }
        const index = pending.indexOf(item);
        if (index >= 0) {
          pending.splice(index, 1);
        }
        item.fn();
      }
    },
  };
}

export async function waitFor(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!condition()) {
    if (performance.now() > deadline) {
      throw new Error("condition timeout");
    }
    await sleep(20);
  }
}

export function offer(id: number, codec: CodecName = "opus", opusProfile: LatencyProfileName = "20-280"): OfferMessage {
  const suffix = (value: number) => String(value).padStart(12, "0");
  return {
    v: 1,
    type: "offer",
    sessionId: `00000000-0000-4000-8000-${suffix(id)}`,
    offerId: `10000000-0000-4000-8000-${suffix(id + 1000)}`,
    codec,
    format: PCM_FORMAT,
    ...(codec === "opus" ? { opus: { profile: opusProfile } } : {}),
    sdp: testOfferSdp(codec, codec === "opus" ? LATENCY_PROFILES[opusProfile].frameMs : 20),
  };
}

export function fakeVolume(level = 50): Volume {
  return {
    async read() {
      return level;
    },
    async set() {},
    subscribe() {
      return () => {};
    },
    subscribeAccepted() {
      return () => {};
    },
    generation() {
      return 0;
    },
    cached() {
      return level;
    },
    published() {
      return level;
    },
    revision() {
      return 0;
    },
  };
}

export function pcmSource(frames: readonly Buffer[], options: { repeat?: boolean } = {}): PcmSource {
  let index = 0;
  return stoppableSource(() => {
    if (frames.length === 0 || (!options.repeat && index >= frames.length)) {
      return null;
    }
    const frame = frames[options.repeat ? index % frames.length : index];
    index += 1;
    return frame;
  });
}

export function sineSource(count: number | null): PcmSource {
  let index = 0;
  return stoppableSource(() => {
    if (count !== null && index >= count) {
      return null;
    }
    const frame = Buffer.alloc(FRAME_BYTES);
    for (let sample = 0; sample < FRAME_SAMPLES; sample++) {
      const value = Math.round(Math.sin((index * FRAME_SAMPLES + sample) / 48) * 8000);
      const offset = sample * 4;
      frame.writeInt16LE(value, offset);
      frame.writeInt16LE(value, offset + 2);
    }
    index += 1;
    return frame;
  });
}

export function pcmSequence(count: number, sample: (frame: number, offset: number) => number): Buffer[] {
  return Array.from({ length: count }, (_, frame) => {
    const pcm = Buffer.alloc(FRAME_BYTES);
    for (let offset = 0; offset < pcm.length; offset += 4) {
      const value = sample(frame, offset);
      pcm.writeInt16LE(value, offset);
      pcm.writeInt16LE(-value, offset + 2);
    }
    return pcm;
  });
}

export function memorySinks(): { sinks: MemoryPlayback[]; createPlayback: () => MemoryPlayback } {
  const sinks: MemoryPlayback[] = [];
  return {
    sinks,
    createPlayback() {
      const sink = createMemoryPlayback();
      sinks.push(sink);
      return sink;
    },
  };
}

export function dropNthRtp(
  transport: { sendRtp: (payload: Buffer, header: RtpHeader) => Promise<number> },
  nth: number,
  onDrop?: () => void,
): number[] {
  const original = transport.sendRtp.bind(transport);
  const attempts: number[] = [];
  let count = 0;
  transport.sendRtp = async (payload: Buffer, header: RtpHeader) => {
    attempts.push(header.sequenceNumber);
    count += 1;
    if (count === nth) {
      onDrop?.();
      return 0;
    }
    return original(payload, header);
  };
  return attempts;
}

export function impairRtp(
  transport: { sendRtp: (payload: Buffer, header: RtpHeader) => Promise<number> },
  options: {
    delayMs?: (attempt: number) => number;
    dropAttempts?: ReadonlySet<number>;
  },
): { readonly attempts: number; readonly dropped: number[] } {
  const original = transport.sendRtp.bind(transport);
  const dropped: number[] = [];
  let attempts = 0;
  transport.sendRtp = async (payload, header) => {
    attempts += 1;
    const attempt = attempts;
    const delay = options.delayMs?.(attempt) ?? 0;
    if (delay > 0) {
      await sleep(delay);
    }
    if (options.dropAttempts?.has(attempt)) {
      dropped.push(attempt);
      return 0;
    }
    return original(payload, header);
  };
  return {
    get attempts() {
      return attempts;
    },
    dropped,
  };
}

export async function openRawControl(port: number): Promise<{ socket: Socket; lines: string[] }> {
  const socket = connect({ host: "127.0.0.1", port });
  const lines: string[] = [];
  let pending = "";
  socket.on("data", (chunk: Buffer) => {
    pending += chunk.toString("utf8");
    while (pending.includes("\n")) {
      const index = pending.indexOf("\n");
      lines.push(pending.slice(0, index));
      pending = pending.slice(index + 1);
    }
  });
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });
  return { socket, lines };
}

export function helloMessage(options: { codecs?: string[]; features?: string[]; frameSizes?: number[]; token?: string } = {}): HelloMessage {
  const codecs = options.codecs ?? ["opus", "flac"];
  return {
    v: 1,
    type: "hello",
    capabilities: {
      codecs,
      ...(codecs.includes("opus") ? { opus: { frameSizes: options.frameSizes ?? [20, 10, 5], features: options.features ?? ["nack", "fec"] } } : {}),
    },
    ...(options.token ? { token: options.token } : {}),
  };
}

export async function openControl(
  port: number,
  options: { token?: string; codecs?: string[]; features?: string[]; frameSizes?: number[] } = {},
): Promise<{ socket: Socket; lines: string[] }> {
  const control = await openRawControl(port);
  control.socket.write(encodeMessage(helloMessage(options)));
  await waitFor(() => control.lines.some((line) => {
    try {
      return parseMessage(line).type === "ready";
    } catch {
      return false;
    }
  }));
  const readyIndex = control.lines.findIndex((line) => parseMessage(line).type === "ready");
  if (readyIndex >= 0) {
    control.lines.splice(readyIndex, 1);
  }
  return control;
}

function stoppableSource(next: () => Buffer | null | undefined): PcmSource {
  let stopped = false;
  return {
    async nextFrame() {
      if (stopped) {
        return null;
      }
      return next() ?? null;
    },
    stop() {
      stopped = true;
    },
  };
}
