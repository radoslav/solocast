import type { RTCPeerConnection } from "werift";
import type { Socket as DgramSocket } from "node:dgram";

const installed = new WeakSet<object>();

type UdpError = Error & { code?: string };

type UdpProtocol = {
  transport?: {
    socket?: DgramSocket;
    closed?: boolean;
  };
};

type MdnsLookup = {
  closed?: boolean;
  mdnsInstance?: {
    on(event: "error", listener: (error: UdpError) => void): void;
  };
};

type IceConnection = {
  protocols?: UdpProtocol[];
  lookup?: MdnsLookup;
};

type DtlsTransportLike = {
  iceTransport?: {
    connection?: IceConnection;
  };
};

export function installUdpErrorHandlers(
  pc: RTCPeerConnection,
  onError: (error: UdpError) => void = (error) => console.error(error),
): void {
  const transports = (pc as unknown as { dtlsTransports?: DtlsTransportLike[] }).dtlsTransports ?? [];
  for (const dtls of transports) {
    const report = (error: UdpError, transportClosed: boolean | undefined) => {
      const peer = pc as unknown as { connectionState?: string; isClosed?: boolean };
      // werift sets isClosed before sending SCTP ABORT and updates connectionState later.
      if (error.code === "ECONNREFUSED" && (peer.isClosed || transportClosed || peer.connectionState === "closed")) {
        return;
      }
      onError(error);
    };
    for (const protocol of dtls.iceTransport?.connection?.protocols ?? []) {
      const socket = protocol.transport?.socket;
      if (!socket || installed.has(socket)) {
        continue;
      }
      installed.add(socket);
      socket.on("error", (error: UdpError) => report(error, protocol.transport?.closed));
    }
    const lookup = dtls.iceTransport?.connection?.lookup;
    const mdns = lookup?.mdnsInstance;
    if (mdns && !installed.has(mdns)) {
      installed.add(mdns);
      mdns.on("error", (error: UdpError) => report(error, lookup.closed));
    }
  }
}
