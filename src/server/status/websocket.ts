import { upgradeWebSocket } from "@hono/node-server";
import { getConnInfo } from "@hono/node-server/conninfo";
import type { Context, Hono } from "hono";
import { parseMessage, serializeMessage, SignalError } from "../../shared/protocol.ts";
import { MAX_MESSAGE_BYTES, OFFER_TIMEOUT_MS } from "../../shared/constants.ts";
import type { Capabilities, ControlMessage } from "../../shared/messages.ts";
import type { ControlEndpoint, ControlHandshake } from "../control.ts";
import type { Volume } from "../volume.ts";
import { closeWebSocket, sendWebSocket, watchWebSocketClose, type StatusHub } from "./ws.ts";
import { dispatchControlItem, handleControlError, queueControlMessage, shiftControlMessage, type ControlEngine, type PendingControl } from "../control.ts";

export interface StatusWebSocketOptions {
  readonly hub: StatusHub;
  readonly volume: Volume | undefined;
  readonly engine: ControlEngine | undefined;
  readonly authToken: string | undefined;
  readonly serverCapabilities: Capabilities | undefined;
}

type WsState = {
  handshake: ControlHandshake;
  helloTimer?: ReturnType<typeof setTimeout>;
  unwatchClose?: () => void;
  pending: PendingControl[];
  tail: { volume: boolean };
  handling: boolean;
  pumpScheduled: boolean;
  lastVolumeSeq: number;
  closed: boolean;
};

const peers = new WeakMap<
  object,
  { send(message: ControlMessage): void; close(): void; remoteAddress: string | undefined }
>();

export function registerStatusWebSocket(app: Hono, options: StatusWebSocketOptions): void {
  const { hub, volume, engine, authToken } = options;
  const wsStates = new WeakMap<object, WsState>();
  app.get(
    "/ws",
    upgradeWebSocket((c) => {
      const remoteAddress = connAddress(c);
      return {
        onOpen(_event, ws) {
          const state: WsState = {
            handshake: { ready: false, capabilities: { codecs: [] } },
            pending: [],
            tail: { volume: false },
            handling: false,
            pumpScheduled: false,
            lastVolumeSeq: 0,
            closed: false,
          };
          wsStates.set(ws, state);
          castPeer(ws, remoteAddress);
          state.unwatchClose = watchWebSocketClose(ws, () => {
            dispose(ws, remoteAddress, state, false);
          });
          state.helloTimer = setTimeout(() => {
            if (!state.handshake.ready) {
              handleControlError(new SignalError("hello_timeout", "hello timeout", true, { handshake: true }), endpointFor(ws, remoteAddress, state));
            }
          }, OFFER_TIMEOUT_MS);
        },
        onMessage(event, ws) {
          const state = wsStates.get(ws);
          if (state && !state.closed) {
            queueControlMessage(state.pending, parseIncoming(event.data), state.tail);
            if (!state.pumpScheduled) {
              state.pumpScheduled = true;
              setImmediate(() => {
                state.pumpScheduled = false;
                pump(ws, remoteAddress, state);
              });
            }
          }
        },
        onClose(_event, ws) {
          const state = wsStates.get(ws);
          if (state) {
            dispose(ws, remoteAddress, state, false);
          }
          wsStates.delete(ws);
        },
      };
    }),
  );

  function pump(
    ws: { send(data: string): void; close(code?: number, reason?: string): void },
    remoteAddress: string | undefined,
    state: WsState,
  ): void {
    if (state.closed || state.handling) {
      return;
    }
    const item = shiftControlMessage(state.pending, state.tail);
    if (item === undefined) {
      return;
    }
    state.handling = true;
    void dispatchControlItem(item, endpointFor(ws, remoteAddress, state)).then(
      () => {
        state.handling = false;
        pump(ws, remoteAddress, state);
      },
      () => {
        state.handling = false;
        dispose(ws, remoteAddress, state, true);
      },
    );
  }

  function dispose(
    ws: { send(data: string): void; close(code?: number, reason?: string): void },
    remoteAddress: string | undefined,
    state: WsState,
    close: boolean,
  ): void {
    if (state.closed) {
      return;
    }
    state.closed = true;
    state.pending.length = 0;
    state.tail.volume = false;
    state.unwatchClose?.();
    state.unwatchClose = undefined;
    if (state.helloTimer !== undefined) {
      clearTimeout(state.helloTimer);
      state.helloTimer = undefined;
    }
    hub.remove(ws);
    if (engine) {
      engine.drop(castPeer(ws, remoteAddress));
    }
    if (close) {
      closeWebSocket(ws);
    }
  }

  function endpointFor(
    ws: { send(data: string): void; close(code?: number, reason?: string): void },
    remoteAddress: string | undefined,
    state: WsState,
  ): ControlEndpoint {
    return {
      peer: castPeer(ws, remoteAddress),
      engine,
      volume,
      volumeOrigin: ws,
      acceptVolumeSeq(seq) {
        if (seq <= state.lastVolumeSeq) {
          return false;
        }
        state.lastVolumeSeq = seq;
        return true;
      },
      handshake: state.handshake,
      authToken,
      serverCapabilities: options.serverCapabilities,
      onReady: () => {
        if (state.helloTimer !== undefined) {
          clearTimeout(state.helloTimer);
          state.helloTimer = undefined;
        }
        hub.add(ws);
      },
      closeOnFatal: (error) => {
        if (!state.handshake.ready || error.handshake) {
          dispose(ws, remoteAddress, state, true);
        }
      },
    };
  }
}

function castPeer(
  ws: { send(data: string): void; close(code?: number, reason?: string): void },
  remoteAddress: string | undefined,
) {
  let peer = peers.get(ws);
  if (!peer) {
    peer = {
      send(message) {
        const payload = serializeMessage(message);
        if (!sendWebSocket(ws, payload)) {
          throw new Error("websocket send failed");
        }
      },
      close() {
        closeWebSocket(ws);
      },
      remoteAddress,
    };
    peers.set(ws, peer);
  }
  return peer;
}

function connAddress(c: Context): string | undefined {
  try {
    const address = getConnInfo(c).remote.address;
    if (typeof address !== "string" || address.length === 0) {
      return undefined;
    }
    return address;
  } catch {
    return undefined;
  }
}

function parseIncoming(data: unknown): PendingControl {
  if (typeof data !== "string" || Buffer.byteLength(data) > MAX_MESSAGE_BYTES) {
    return { error: new SignalError("invalid_message", "invalid message") };
  }
  try {
    return { message: parseMessage(data) };
  } catch (error) {
    return { error };
  }
}
