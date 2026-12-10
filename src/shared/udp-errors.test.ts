import { expect, test } from "vitest";
import { EventEmitter } from "node:events";
import { createDataPeer } from "./peer.ts";
import { installUdpErrorHandlers } from "./udp-errors.ts";

test("mDNS errors after transport close are handled", () => {
  const lookup = { closed: false, mdnsInstance: new EventEmitter() };
  const pc = {
    connectionState: "closed",
    dtlsTransports: [
      { iceTransport: { connection: { protocols: [], lookup } } }
    ],
  } as unknown as import("werift").RTCPeerConnection;
  installUdpErrorHandlers(pc);
  lookup.closed = true;
  lookup.mdnsInstance.emit("error", Object.assign(new Error("closed"), { code: "ECONNREFUSED" }));
  expect(lookup.mdnsInstance.listenerCount("error")).toBe(1);
});

test("UDP handler is idempotent and suppresses only post-close ECONNREFUSED", async () => {
  const pc = createDataPeer();
  pc.createDataChannel("test");
  await pc.setLocalDescription(await pc.createOffer());
  const protocol = (pc.dtlsTransports[0]?.iceTransport.connection as unknown as {
    protocols: Array<{ transport: { socket: import("node:dgram").Socket; closed: boolean } }>;
  }).protocols[0]!;
  if (!protocol) {
    throw new Error("missing UDP protocol");
  }
  const socket = protocol.transport.socket;
  const errors: string[] = [];
  const before = socket.listenerCount("error");
  installUdpErrorHandlers(pc, (error) => errors.push(error.code ?? ""));
  installUdpErrorHandlers(pc, (error) => errors.push(error.code ?? ""));
  expect(socket.listenerCount("error")).toBe(before + 1);
  protocol.transport.closed = true;
  socket.emit("error", Object.assign(new Error("closed"), { code: "ECONNREFUSED" }));
  expect(errors).toEqual([]);
  protocol.transport.closed = false;
  socket.emit("error", Object.assign(new Error("active"), { code: "ECONNREFUSED" }));
  expect(errors).toEqual(["ECONNREFUSED"]);
  await pc.close();
});

test("UDP refusal is suppressed while peer close is in progress", async () => {
  const pc = createDataPeer();
  pc.createDataChannel("test");
  await pc.setLocalDescription(await pc.createOffer());
  const protocol = (pc.dtlsTransports[0]?.iceTransport.connection as unknown as {
    protocols: Array<{ transport: { socket: import("node:dgram").Socket; closed: boolean } }>;
  }).protocols[0]!;
  const socket = protocol.transport.socket;
  const errors: string[] = [];
  installUdpErrorHandlers(pc, (error) => errors.push(error.code ?? ""));

  const closing = pc.close();
  socket.emit("error", Object.assign(new Error("closing"), { code: "ECONNREFUSED" }));
  await closing;

  expect(errors).toEqual([]);
});
