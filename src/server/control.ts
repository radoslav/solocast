import { messageOf } from "../shared/cli.ts";
import { negotiateCapabilities, makeReady, SERVER_CAPABILITIES } from "../shared/capabilities.ts";
import { SignalError } from "../shared/errors.ts";
import { tokenMatches } from "./auth.ts";
import type { Capabilities, HelloMessage, OfferMessage, SignalMessage } from "../shared/messages.ts";
import { makeError, parseMessage } from "../shared/protocol.ts";
import type { EnginePeer, SessionEngine } from "./engine.ts";
import type { Volume } from "./volume.ts";

export type ControlEngine = Pick<SessionEngine, "offer" | "noteEos" | "drop">;

export interface ControlHandshake {
  ready: boolean;
  capabilities: Capabilities;
}

export interface ControlEndpoint {
  readonly peer: EnginePeer;
  readonly engine?: ControlEngine;
  readonly volume?: Volume;
  readonly volumeOrigin?: object;
  readonly acceptVolumeSeq?: (seq: number) => boolean;
  readonly onOffer?: (offer: OfferMessage) => void;
  readonly closeOnFatal?: (error: SignalError) => void;
  readonly handshake?: ControlHandshake;
  readonly authToken?: string;
  readonly serverCapabilities?: Capabilities;
  readonly onReady?: () => void;
}

export type PendingControl = { message?: SignalMessage; error?: unknown };

export async function handleControlText(text: string, endpoint: ControlEndpoint): Promise<void> {
  try {
    await handleControlMessage(parseMessage(text), endpoint);
  } catch (err) {
    handleControlError(err, endpoint);
  }
}

export async function handleControlMessage(message: SignalMessage, endpoint: ControlEndpoint): Promise<void> {
  try {
    const handshake = endpoint.handshake;
    if (handshake) {
      if (message.type === "hello") {
        acceptHello(message, endpoint, handshake);
        return;
      }
      if (!handshake.ready || message.type === "ready") {
        throw handshakeError("invalid_state", "hello must complete first");
      }
    }
    if (message.type === "volume") {
      if (!endpoint.volume) {
        endpoint.peer.send(makeError("volume_unavailable", "volume unavailable", false));
        return;
      }
      if (message.seq === undefined || (endpoint.acceptVolumeSeq && !endpoint.acceptVolumeSeq(message.seq))) {
        throw new SignalError("invalid_volume", "invalid volume", false);
      }
      void endpoint.volume.set(message.level, endpoint.volumeOrigin ?? endpoint.peer, message.seq).catch((err) => {
        endpoint.peer.send(makeError("volume_unavailable", messageOf(err, "volume unavailable"), false));
      });
      return;
    }
    const engine = endpoint.engine;
    if (message.type === "offer") {
      if (!engine) {
        throw sessionError("cast_unavailable", "cast unavailable", message);
      }
      if (handshake && !handshake.capabilities.codecs.includes(message.codec)) {
        throw sessionError("unsupported_codec", "codec was not negotiated", message);
      }
      if (message.codec === "opus") {
        const expectedProfile = handshake?.capabilities.opus?.profile;
        if (!expectedProfile || message.opus?.profile !== expectedProfile) {
          throw sessionError("invalid_offer", "Opus profile does not match ready", message);
        }
      }
      endpoint.onOffer?.(message);
      engine.offer(endpoint.peer, message);
      return;
    }
    if (message.type === "eos") {
      if (!engine) {
        throw new SignalError("cast_unavailable", "cast unavailable");
      }
      engine.noteEos(endpoint.peer, message);
      return;
    }
    if (!engine) {
      throw new SignalError("cast_unavailable", "cast unavailable");
    }
    throw new SignalError("invalid_message", "unexpected client message");
  } catch (err) {
    handleControlError(err, endpoint);
  }
}

export function queueControlMessage(pending: PendingControl[], item: PendingControl, tail: { volume: boolean }): void {
  if (item.message?.type === "volume") {
    if (tail.volume && pending.length > 0) {
      pending[pending.length - 1] = item;
    } else {
      pending.push(item);
    }
    tail.volume = true;
    return;
  }
  pending.push(item);
  tail.volume = false;
}

export function shiftControlMessage(pending: PendingControl[], tail: { volume: boolean }): PendingControl | undefined {
  const item = pending.shift();
  if (pending.length === 0) {
    tail.volume = false;
  }
  return item;
}

export async function dispatchControlItem(item: PendingControl, endpoint: ControlEndpoint): Promise<void> {
  if (item.error !== undefined) {
    handleControlError(item.error, endpoint);
    return;
  }
  if (item.message) {
    await handleControlMessage(item.message, endpoint);
  }
}

export function handleControlError(cause: unknown, endpoint: ControlEndpoint): void {
  const error = cause instanceof SignalError
    ? cause
    : new SignalError("invalid_message", messageOf(cause, "invalid message"));
  const sessionScoped = error.scope === "session" && !!error.sessionId && !!error.offerId;
  const id = sessionScoped ? { sessionId: error.sessionId, offerId: error.offerId } : undefined;
  try {
    endpoint.peer.send(makeError(error.code, error.message, error.fatal, id, error.profile));
  } finally {
    if (error.fatal && !sessionScoped) {
      endpoint.engine?.drop(endpoint.peer);
      endpoint.closeOnFatal?.(error);
    }
  }
}

function acceptHello(message: HelloMessage, endpoint: ControlEndpoint, handshake: ControlHandshake): void {
  if (handshake.ready) {
    throw handshakeError("invalid_state", "duplicate hello");
  }
  if (!tokenMatches(message.token, endpoint.authToken)) {
    throw handshakeError("unauthorized", "unauthorized");
  }
  const serverCapabilities = endpoint.serverCapabilities ?? (endpoint.engine ? SERVER_CAPABILITIES : { codecs: [] });
  const commonCodecs = serverCapabilities.codecs.filter((codec) => message.capabilities.codecs.includes(codec));
  const capabilities = negotiateCapabilities(message.capabilities, serverCapabilities);
  if (message.capabilities.codecs.length > 0 && capabilities.codecs.length === 0 && endpoint.engine) {
    if (commonCodecs.includes("opus") && serverCapabilities.opus?.profile) {
      throw handshakeError("unsupported_profile", "Opus profile is not supported by the client", serverCapabilities.opus.profile);
    }
    throw handshakeError("unsupported_codec", "no common codec");
  }
  handshake.capabilities = capabilities;
  handshake.ready = true;
  endpoint.peer.send(makeReady(capabilities));
  endpoint.onReady?.();
}

function handshakeError(code: string, message: string, profile?: SignalError["profile"]): SignalError {
  return new SignalError(code, message, true, { handshake: true, ...(profile ? { profile } : {}) });
}

function sessionError(code: string, message: string, id: OfferMessage): SignalError {
  return new SignalError(code, message, true, { scope: "session", id });
}
