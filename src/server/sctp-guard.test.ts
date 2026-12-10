import { expect, test } from "vitest";
import type { RTCPeerConnection } from "werift";
import { createDataPeer } from "../shared/peer.ts";
import { installSctpGuards, SCTP_GUARD_TESTING } from "./sctp-guard.ts";
import { flush } from "../test/fixtures.ts";

type Chunk = { tsn: number; flags: number; userData: Buffer };

function association() {
  const listeners: Array<(streamId: number, ppId: number, data: Buffer) => Promise<void> | void> = [];
  const inboundStreams: Record<number, { reassembly: Chunk[]; addChunk(chunk: Chunk): void }> = {};
  return {
    inboundStreams,
    listeners,
    onReceive: {
      allUnsubscribe() {
        listeners.length = 0;
      },
      subscribe(listener: (streamId: number, ppId: number, data: Buffer) => Promise<void> | void) {
        listeners.push(listener);
        return {
          unSubscribe() {
            const index = listeners.indexOf(listener);
            if (index >= 0) {
              listeners.splice(index, 1);
            }
          },
        };
      },
    },
    getInboundStream(streamId: number) {
      inboundStreams[streamId] ??= {
        reassembly: [],
        addChunk(chunk: Chunk) {
          this.reassembly.push(chunk);
          this.reassembly.sort((a, b) => a.tsn - b.tsn);
        },
      };
      return inboundStreams[streamId]!;
    },
    receiveDataChunk(chunk: Chunk) {
      this.getInboundStream(1).addChunk(chunk);
    },
  };
}

function peerFor(assoc: ReturnType<typeof association>, errors: Error[]) {
  return {
    sctp: {
      sctp: assoc,
      datachannelReceive: async () => undefined,
    },
    close: async () => undefined,
  } as unknown as RTCPeerConnection;
}

test("SCTP guard rejects an oversized fragmented message before delivery", () => {
  const assoc = association();
  const errors: Error[] = [];
  const pc = peerFor(assoc, errors);
  installSctpGuards(pc, (err) => errors.push(err), { maxReassemblyBytes: 1_000_000 });
  assoc.receiveDataChunk({ tsn: 0, flags: 2, userData: Buffer.alloc(40_000) });
  expect(errors).toHaveLength(0);
  assoc.receiveDataChunk({ tsn: 1, flags: 0, userData: Buffer.alloc(40_000) });
  expect(errors).toHaveLength(1);
  expect(errors[0]?.message).toContain("message exceeds");
});

test("SCTP guard rejects aggregate reassembly overflow", () => {
  const assoc = association();
  const errors: Error[] = [];
  const pc = peerFor(assoc, errors);
  installSctpGuards(pc, (err) => errors.push(err), { maxMessageBytes: 1000, maxReassemblyBytes: 100 });
  assoc.receiveDataChunk({ tsn: 0, flags: 3, userData: Buffer.alloc(60) });
  expect(errors).toHaveLength(0);
  assoc.receiveDataChunk({ tsn: 1, flags: 3, userData: Buffer.alloc(60) });
  expect(errors).toHaveLength(1);
  expect(errors[0]?.message).toContain("reassembly exceeds");
});

test("SCTP guard cleanup removes subscriptions and restores patched methods", () => {
  const assoc = association();
  const errors: Error[] = [];
  const pc = peerFor(assoc, errors);
  const originalGetInboundStream = assoc.getInboundStream;
  const originalReceiveDataChunk = assoc.receiveDataChunk;
  const stream = assoc.getInboundStream(1);
  const originalAddChunk = stream.addChunk;
  const cleanup = installSctpGuards(pc, (err) => errors.push(err));

  assoc.getInboundStream(1);
  expect(assoc.listeners).toHaveLength(1);
  expect(stream.addChunk).not.toBe(originalAddChunk);
  cleanup();
  cleanup();

  expect(assoc.listeners).toHaveLength(0);
  expect(assoc.getInboundStream).toBe(originalGetInboundStream);
  expect(assoc.receiveDataChunk).toBe(originalReceiveDataChunk);
  expect(stream.addChunk).toBe(originalAddChunk);
});

test("contiguous message size works across TSN wrap", () => {
  const chunks = [
    { tsn: 0xffff_fffe, flags: 2, userData: Buffer.alloc(10) },
    { tsn: 0xffff_ffff, flags: 0, userData: Buffer.alloc(20) },
    { tsn: 0, flags: 1, userData: Buffer.alloc(30) },
  ];
  expect(SCTP_GUARD_TESTING.contiguousMessageBytes(chunks, 0)).toBe(60);
});

test("an unknown PPID becomes a handled error on the real werift path", async () => {
  const pc = createDataPeer();
  const errors: Error[] = [];
  try {
    pc.createDataChannel("guard-test", { ordered: true });
    await pc.setLocalDescription(await pc.createOffer());
    installSctpGuards(pc, (err) => errors.push(err));
    const transport = pc.sctp as any;
    transport.dataChannels[1] = {};
    transport.sctp.onReceive.execute(1, 0xffff, Buffer.alloc(0));
    await flush();
    expect(errors).toHaveLength(1);
  } finally {
    (pc.sctp as any).dataChannels = {};
    await pc.close();
  }
});
