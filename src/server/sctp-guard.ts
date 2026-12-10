import type { RTCPeerConnection } from "werift";
import { FLAC_MAX_MESSAGE_BYTES } from "../shared/constants.ts";

export const SCTP_MAX_REASSEMBLY_BYTES = 4 * 1024 * 1024;

const FIRST_FRAGMENT = 0x02;
const LAST_FRAGMENT = 0x01;

type DataChunk = {
  readonly tsn: number;
  readonly flags: number;
  readonly userData: Buffer;
};

type InboundStream = {
  readonly reassembly: DataChunk[];
  addChunk(chunk: DataChunk): void;
};

type ReceiveMessage = (streamId: number, ppId: number, data: Buffer) => Promise<void> | void;

type Association = {
  readonly inboundStreams: Record<number, InboundStream>;
  readonly onReceive: {
    allUnsubscribe(): void;
    subscribe(listener: ReceiveMessage): { unSubscribe(): void };
  };
  getInboundStream(streamId: number): InboundStream;
  receiveDataChunk(chunk: DataChunk): void;
};

type SctpTransport = {
  readonly sctp?: Association;
  readonly datachannelReceive?: ReceiveMessage;
};

export function installSctpGuards(
  pc: RTCPeerConnection,
  onError: (err: Error) => void,
  limits: { maxMessageBytes?: number; maxReassemblyBytes?: number } = {},
): () => void {
  const maxMessageBytes = limits.maxMessageBytes ?? FLAC_MAX_MESSAGE_BYTES;
  const maxReassemblyBytes = limits.maxReassemblyBytes ?? SCTP_MAX_REASSEMBLY_BYTES;
  const transport = pc.sctp as unknown as SctpTransport;
  const association = transport.sctp;
  const receive = transport.datachannelReceive;
  if (!association || !receive) {
    throw new Error("werift SCTP guard is unavailable");
  }

  const fail = (cause: unknown) => {
    const error = cause instanceof Error ? cause : new Error(String(cause));
    try {
      onError(error);
    } catch {
      void pc.close().catch(() => undefined);
    }
  };

  association.onReceive.allUnsubscribe();
  const receiveSubscription = association.onReceive.subscribe(async (streamId, ppId, data) => {
    try {
      await receive.call(transport, streamId, ppId, data);
    } catch (err) {
      fail(err);
    }
  });

  const originalGetInboundStream = association.getInboundStream;
  const patched = new Map<InboundStream, InboundStream["addChunk"]>();
  association.getInboundStream = (streamId) => {
    const stream = originalGetInboundStream.call(association, streamId);
    if (!patched.has(stream)) {
      const originalAddChunk = stream.addChunk;
      patched.set(stream, originalAddChunk);
      stream.addChunk = (chunk) => {
        originalAddChunk.call(stream, chunk);
        const messageBytes = contiguousMessageBytes(stream.reassembly, chunk.tsn);
        if (messageBytes > maxMessageBytes) {
          throw new Error(`SCTP message exceeds ${maxMessageBytes} bytes`);
        }
        const aggregate = Object.values(association.inboundStreams).reduce(
          (total, inbound) => total + inbound.reassembly.reduce((size, item) => size + item.userData.length, 0),
          0,
        );
        if (aggregate > maxReassemblyBytes) {
          throw new Error(`SCTP reassembly exceeds ${maxReassemblyBytes} bytes`);
        }
      };
    }
    return stream;
  };

  const originalReceiveDataChunk = association.receiveDataChunk;
  association.receiveDataChunk = (chunk) => {
    try {
      originalReceiveDataChunk.call(association, chunk);
    } catch (err) {
      fail(err);
    }
  };

  let installed = true;
  return () => {
    if (!installed) {
      return;
    }
    installed = false;
    receiveSubscription.unSubscribe();
    association.getInboundStream = originalGetInboundStream;
    association.receiveDataChunk = originalReceiveDataChunk;
    for (const [stream, addChunk] of patched) {
      stream.addChunk = addChunk;
    }
    patched.clear();
  };
}

function contiguousMessageBytes(chunks: DataChunk[], tsn: number): number {
  const index = chunks.findIndex((chunk) => chunk.tsn === tsn);
  if (index < 0) {
    throw new Error("missing SCTP chunk in reassembly");
  }
  let start = index;
  while (start > 0) {
    const current = chunks[start]!;
    if (current.flags & FIRST_FRAGMENT) {
      break;
    }
    const previous = chunks[start - 1]!;
    if ((previous.flags & LAST_FRAGMENT) || ((previous.tsn + 1) >>> 0) !== current.tsn) {
      break;
    }
    start -= 1;
  }
  let end = index;
  while (end < chunks.length - 1) {
    const current = chunks[end]!;
    if (current.flags & LAST_FRAGMENT) {
      break;
    }
    const next = chunks[end + 1]!;
    if ((next.flags & FIRST_FRAGMENT) || ((current.tsn + 1) >>> 0) !== next.tsn) {
      break;
    }
    end += 1;
  }
  let bytes = 0;
  for (let position = start; position <= end; position += 1) {
    bytes += chunks[position]!.userData.length;
  }
  return bytes;
}

export const SCTP_GUARD_TESTING = { contiguousMessageBytes };
