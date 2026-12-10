/// <reference lib="dom" />
import { createBrowserCast, type BrowserPeer } from "./cast.ts";
import { BrowserSignalingConnection } from "./page-socket.ts";
import { CastFlow, opusErrorStatus, unsupportedOpusFrame } from "./cast-flow.ts";
import { VolumeSync } from "./volume-sync.ts";
import { CAST_LABEL_MAX, STATUS_MAX_LINES, STATUS_TIME_CHARS } from "../../shared/constants.ts";
import { isVolumeLevel } from "../../shared/message-parser.ts";
import type { ServerMessage } from "../../shared/messages.ts";

export { createCastSession } from "../../shared/cast-session.ts";
export { createBrowserCast } from "./cast.ts";
export { opusErrorStatus, unsupportedOpusFrame } from "./cast-flow.ts";

export function bindPage(doc: Document): void {
  const log = requireElement<HTMLElement>(doc, "log");
  const level = requireElement<HTMLElement>(doc, "level");
  const set = requireElement<HTMLInputElement>(doc, "set");
  const statusLabel = requireElement<HTMLElement>(doc, "status");
  const statusLoading = requireElement<HTMLElement>(doc, "status-loading");
  const statusProgress = requireElement<HTMLProgressElement>(doc, "status-progress");
  const cast = requireElement<HTMLButtonElement>(doc, "cast");
  const codec = requireElement<HTMLSelectElement>(doc, "codec");
  const scheme = location.protocol === "https:" ? "wss://" : "ws://";
  const signalingUrl = `${scheme}${location.host}/ws`;
  const pageUrl = new URL(location.href);
  const authToken = pageUrl.searchParams.get("token") ?? undefined;
  if (authToken) {
    pageUrl.searchParams.delete("token");
    history.replaceState(null, "", `${pageUrl.pathname}${pageUrl.search}${pageUrl.hash}`);
  }
  const pageCast = createBrowserCast({
    PeerConnection: RTCPeerConnection as unknown as new (config: { iceServers: never[] }) => BrowserPeer,
    timers: {
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
    },
    onError(error) {
      console.error(error);
      void castFlow.stop(false, (opusErrorStatus(error, codec.value === "flac" ? undefined : signaling.opusProfile) ?? (error.message || "Cast")).slice(0, CAST_LABEL_MAX));
    },
  });
  let dragging = false;
  const volumeSync = new VolumeSync({
    isDisabled: () => set.disabled,
    sendVolume: (level, seq) => signaling.sendVolume(level, seq),
    onChange: showLevel,
  });
  const signaling = new BrowserSignalingConnection({
    url: signalingUrl,
    authToken,
    onConnecting: () => {
      volumeSync.reset();
      showStatus("Connecting", "loading");
    },
    onReady: () => {
      if (!castFlow.casting && !castFlow.starting) {
        showReadyStatus();
      }
    },
    onClose: (error) => {
      volumeSync.reset();
      castFlow.release();
      pageCast.onSocketClose();
      showStatus(opusErrorStatus(error, codec.value === "flac" ? undefined : signaling.opusProfile) ?? "Disconnected", "idle");
    },
    onFrame: (frame) => onSocketFrame(frame),
  });
  const castFlow = new CastFlow({
    pageCast,
    signaling,
    castButton: cast,
    codecSelect: codec,
    showStatus,
    showReadyStatus,
    reportLine: prependClientLine,
  });

  function showStatus(label: string, mode: "loading" | "active" | "idle"): void {
    statusLabel.textContent = label;
    const loading = mode === "loading";
    statusLoading.classList.toggle("hidden", !loading);
    if (loading) {
      statusProgress.removeAttribute("value");
    } else if (mode === "active") {
      statusProgress.value = 100;
    } else {
      statusProgress.value = 0;
    }
  }

  function showReadyStatus(): void {
    const unsupported = codec.value === "flac" ? undefined : unsupportedOpusFrame(signaling.opusProfile);
    showStatus(unsupported ?? "Ready", "idle");
  }

  function showLevel(next: number): void {
    level.textContent = String(next);
    set.disabled = false;
    if (!dragging) {
      set.value = String(next);
    }
  }

  function renderLines(lines: string[]): void {
    log.textContent = lines.slice().reverse().slice(0, STATUS_MAX_LINES).join("\n");
  }

  function prependLine(text: string): void {
    const lines = log.textContent ? log.textContent.split("\n") : [];
    lines.unshift(text);
    log.textContent = lines.slice(0, STATUS_MAX_LINES).join("\n");
  }

  let lastClientLine = "";

  function prependClientLine(text: string): void {
    if (text === lastClientLine) {
      return;
    }
    lastClientLine = text;
    prependLine(`${new Date().toTimeString().slice(0, STATUS_TIME_CHARS)} ${text}`);
  }

  function onSocketFrame(message: ServerMessage): void {
    if (message.type === "ready") {
      return;
    }
    if (message.type === "snapshot") {
      renderLines(message.lines);
      volumeSync.handleRemote(message);
      pageCast.onMessage(message);
      return;
    }
    if (message.type === "line") {
      prependLine(message.text);
      pageCast.onMessage(message);
      return;
    }
    if (message.type === "volume") {
      volumeSync.handleRemote(message);
      pageCast.onMessage(message);
      return;
    }
    if (message.type === "error") {
      console.error(String(message.message || "error"));
    }
    pageCast.onMessage(message);
  }

  signaling.open().catch(() => undefined);

  cast.addEventListener("click", () => castFlow.startFlow());

  codec.addEventListener("change", () => {
    if (!castFlow.casting && !castFlow.starting && signaling.isOpen) {
      showReadyStatus();
    }
  });

  set.addEventListener("pointerdown", () => {
    dragging = true;
  });
  set.addEventListener("pointerup", () => {
    dragging = false;
  });
  set.addEventListener("input", () => {
    const next = Number(set.value);
    if (set.disabled || !isVolumeLevel(next)) {
      return;
    }
    showLevel(next);
    volumeSync.enqueue(next);
  });
  set.addEventListener("change", () => {
    dragging = false;
    volumeSync.flush();
  });
}

function requireElement<T extends Element>(doc: Document, id: string): T {
  const el = doc.getElementById(id);
  if (!el) {
    throw new Error(`missing ${id}`);
  }
  return el as unknown as T;
}
