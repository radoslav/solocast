import diagnosticsChannel from "node:diagnostics_channel";
import type { Socket } from "node:dgram";
import * as nodeDgram from "node:dgram";
import { createRequire } from "node:module";

const QUIET = new Set([
  "ECONNREFUSED",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EHOSTDOWN",
  "ENETDOWN",
  "ECONNRESET",
  "EMSGSIZE",
]);

type CreateSocket = typeof nodeDgram.createSocket;
type ArmedCreate = CreateSocket & { armed?: boolean };

const require = createRequire(import.meta.url);
const attached = new WeakSet<Socket>();
let armed = false;

function onSocketError(err: Error): void {
  const code = "code" in err && typeof err.code === "string" ? err.code : "";
  if (QUIET.has(code)) {
    return;
  }
  console.error(err);
}

function attach(socket: Socket): void {
  if (attached.has(socket)) {
    return;
  }
  attached.add(socket);
  socket.on("error", onSocketError);
}

function isSocket(value: unknown): value is Socket {
  return !!value && typeof value === "object" && "on" in value && typeof value.on === "function";
}

function wrapCreate(mod: { createSocket: CreateSocket }): void {
  const original = mod.createSocket;
  if ((original as ArmedCreate).armed) {
    return;
  }
  const wrapped = function (this: unknown, ...args: Parameters<CreateSocket>) {
    const socket = Reflect.apply(original, this, args) as Socket;
    attach(socket);
    return socket;
  } as ArmedCreate;
  wrapped.armed = true;
  try {
    mod.createSocket = wrapped as CreateSocket;
  } catch {
    return;
  }
}

export function armUdpSockets(): void {
  if (armed) {
    return;
  }
  armed = true;
  diagnosticsChannel.channel("udp.socket").subscribe((message) => {
    if (!message || typeof message !== "object" || !("socket" in message)) {
      return;
    }
    const socket = message.socket;
    if (!isSocket(socket)) {
      return;
    }
    attach(socket);
  });
  const cjs = require("dgram") as typeof nodeDgram;
  wrapCreate(cjs);
  if (cjs !== nodeDgram) {
    wrapCreate(nodeDgram);
  }
  const nodeModule = require("node:module") as { syncBuiltinESMExports?: () => void };
  nodeModule.syncBuiltinESMExports?.();
}
