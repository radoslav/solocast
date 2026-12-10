import { MAX_MESSAGE_BYTES } from "../../shared/constants.ts";
import { serializeMessage, utf8Length } from "../../shared/message-parser.ts";
import { makeError, MAX_OUTBOUND_BYTES } from "../../shared/protocol.ts";
import type { StatusSnapshot } from "../../shared/messages.ts";

const MAX_LINES = 50;

type BrowserSocket = {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  readonly bufferedAmount?: number;
  raw?: unknown;
};

type SocketState = {
  closed: boolean;
  onLocalClose?: () => void;
};

const socketStates = new WeakMap<object, SocketState>();

export type StatusHub = {
  push(line: string): void;
  add(socket: BrowserSocket): void;
  remove(socket: BrowserSocket): void;
  dropClients(): void;
  setLevel(level: number | undefined, revision: number): void;
  volume(level: number, revision: number, origin?: object, seq?: number): void;
  publishInitial(level: number, revision: number): void;
};

export function createHub(): StatusHub {
  const lines: string[] = [];
  const clients = new Set<BrowserSocket>();
  let level: number | undefined;
  let revision = 0;
  let published = false;

  function push(line: string): void {
    lines.push(line);
    if (lines.length > MAX_LINES) {
      lines.shift();
    }
    const payload = statusPayload({ type: "line", text: line });
    for (const client of clients) {
      if (!send(client, payload)) {
        clients.delete(client);
      }
    }
  }

  function add(socket: BrowserSocket): void {
    clients.add(socket);
    const payload = statusPayload(snapshot());
    if (!send(socket, payload)) {
      clients.delete(socket);
    }
  }

  function remove(socket: BrowserSocket): void {
    clients.delete(socket);
    stateFor(socket).closed = true;
  }

  function dropClients(): void {
    for (const client of clients) {
      closeWebSocket(client);
    }
    clients.clear();
  }

  function setLevel(next: number | undefined, nextRevision: number): void {
    level = next;
    revision = nextRevision;
  }

  function volume(next: number, nextRevision: number, origin?: object, seq?: number): void {
    level = next;
    revision = nextRevision;
    published = true;
    const payload = serializeMessage({ v: 1, type: "volume", level: next, revision: nextRevision });
    const ackPayload = origin !== undefined && seq !== undefined
      ? serializeMessage({ v: 1, type: "volume", level: next, revision: nextRevision, ack: seq })
      : undefined;
    for (const client of clients) {
      if (!send(client, client === origin && ackPayload !== undefined ? ackPayload : payload)) {
        clients.delete(client);
      }
    }
  }

  function publishInitial(next: number, nextRevision: number): void {
    if (published) {
      return;
    }
    volume(next, nextRevision);
  }

  function snapshot(): StatusSnapshot {
    const frame: StatusSnapshot = {
      type: "snapshot",
      lines: lines.slice(),
    };
    return {
      ...frame,
      ...(level === undefined ? {} : { level, revision }),
    };
  }

  return { push, add, remove, dropClients, setLevel, volume, publishInitial };
}

export function sendWebSocket(client: BrowserSocket, payload: string): boolean {
  const state = stateFor(client);
  if (state.closed) {
    return false;
  }
  if (bufferedAmount(client) + utf8Length(payload) > MAX_OUTBOUND_BYTES) {
    markClosed(client);
    try {
      client.send(serializeMessage(makeError("congestion", "websocket congestion", true)));
    } catch {
      // Congestion notification is best-effort.
    }
    closeClient(client);
    return false;
  }
  try {
    client.send(payload);
    return true;
  } catch {
    markClosed(client);
    closeClient(client);
    return false;
  }
}

export function closeWebSocket(client: BrowserSocket): void {
  markClosed(client);
  closeClient(client);
}

export function watchWebSocketClose(client: BrowserSocket, handler: () => void): () => void {
  const state = stateFor(client);
  if (state.closed) {
    handler();
    return () => {};
  }
  state.onLocalClose = handler;
  return () => {
    if (state.onLocalClose === handler) {
      state.onLocalClose = undefined;
    }
  };
}

function send(client: BrowserSocket, payload: string): boolean {
  return sendWebSocket(client, payload);
}

function stateFor(client: BrowserSocket): SocketState {
  let state = socketStates.get(client);
  if (!state) {
    state = { closed: false };
    socketStates.set(client, state);
  }
  return state;
}

function markClosed(client: BrowserSocket): void {
  const state = stateFor(client);
  if (state.closed) {
    return;
  }
  state.closed = true;
  const handler = state.onLocalClose;
  state.onLocalClose = undefined;
  try {
    handler?.();
  } catch {
    // Closing the transport must not depend on application cleanup.
  }
}

function bufferedAmount(client: BrowserSocket): number {
  if (typeof client.bufferedAmount === "number") {
    return client.bufferedAmount;
  }
  const raw = client.raw;
  if (raw && typeof raw === "object" && "bufferedAmount" in raw && typeof raw.bufferedAmount === "number") {
    return raw.bufferedAmount;
  }
  return 0;
}

function statusPayload(frame: StatusSnapshot | { type: "line"; text: string }): string {
  if (frame.type === "line") {
    return serializeMessage({ type: "line", text: fitText(frame.text, (text) => ({ type: "line", text })) });
  }
  const lines: string[] = [];
  for (let index = frame.lines.length - 1; index >= 0; index -= 1) {
    const line = frame.lines[index];
    if (line === undefined) {
      continue;
    }
    const candidate = [line, ...lines];
    if (statusSize({ ...frame, lines: candidate }) <= MAX_MESSAGE_BYTES) {
      lines.splice(0, lines.length, ...candidate);
      continue;
    }
    if (lines.length === 0) {
      lines.push(fitText(line, (text) => ({ ...frame, lines: [text] })));
    }
    break;
  }
  return serializeMessage({ ...frame, lines });
}

function fitText(text: string, frame: (text: string) => unknown): string {
  let low = 0;
  let high = text.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (statusSize(frame(text.slice(0, middle))) <= MAX_MESSAGE_BYTES) {
      low = middle;
    } else {
      high = middle - 1;
    }
  }
  return text.slice(0, low);
}

function statusSize(frame: unknown): number {
  return utf8Length(JSON.stringify(frame));
}

function closeClient(client: BrowserSocket): void {
  try {
    const raw = client.raw;
    if (isTerminable(raw)) {
      raw.terminate();
      return;
    }
    client.close();
  } catch {}
}

function isTerminable(value: unknown): value is { terminate(): void } {
  if (!value || typeof value !== "object" || !("terminate" in value)) {
    return false;
  }
  return typeof value.terminate === "function";
}
