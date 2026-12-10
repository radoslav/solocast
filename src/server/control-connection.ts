import type { Socket } from "node:net";
import { OFFER_TIMEOUT_MS } from "../shared/constants.ts";
import { ControlWriteQueue, encodeMessage, LineBuffer, makeError, parseMessage, SignalError } from "../shared/protocol.ts";
import { dispatchControlItem, handleControlError, queueControlMessage, shiftControlMessage, type ControlEngine, type ControlHandshake, type PendingControl } from "./control.ts";
import type { EnginePeer } from "./engine.ts";
import type { Capabilities } from "../shared/messages.ts";
import type { Volume } from "./volume.ts";

interface ControlConnectionOptions {
  readonly engine: ControlEngine;
  readonly volume: Volume;
  readonly authToken?: string;
  readonly offerTimeoutMs: number;
  readonly serverCapabilities?: Capabilities;
  readonly onReady: (peer: EnginePeer) => void;
  readonly onDispose: (peer: EnginePeer) => void;
}

export function createControlConnection(socket: Socket, options: ControlConnectionOptions): EnginePeer {
  const { engine, volume } = options;
  const lines = new LineBuffer();
  const pending: PendingControl[] = [];
  const tail = { volume: false };
  let handling = false;
  let closed = false;
  let sawOffer = false;
  let volumeSeen = false;
  let lastVolumeSeq = 0;
  let helloTimer: ReturnType<typeof setTimeout> | undefined;
  let offerTimer: ReturnType<typeof setTimeout> | undefined;
  const output = new ControlWriteQueue(
    (data) => socket.write(data),
    () => {
      try {
        // Congestion is final and best-effort; ordinary writes remain queued until drain.
        socket.write(encodeMessage(makeError("congestion", "control congestion", true)));
      } catch {
        // The connection is already unusable.
      }
      dispose();
    },
  );
  const handshake: ControlHandshake = {
    ready: false,
    capabilities: { codecs: [] },
  };
  const peer: EnginePeer = {
    send(message) {
      if (!closed) {
        output.push(encodeMessage(message));
      }
    },
    close() {
      dispose();
    },
  };
  const endpoint = {
    peer,
    engine,
    volume,
    volumeOrigin: peer,
    acceptVolumeSeq(seq: number) {
      if (seq <= lastVolumeSeq) {
        return false;
      }
      lastVolumeSeq = seq;
      return true;
    },
    handshake,
    authToken: options.authToken,
    serverCapabilities: options.serverCapabilities,
    closeOnFatal: () => peer.close(),
    onReady: () => {
      options.onReady(peer);
      if (helloTimer !== undefined) {
        clearTimeout(helloTimer);
        helloTimer = undefined;
      }
      offerTimer = setTimeout(() => {
        if (!sawOffer) {
          handleControlError(new SignalError("invalid_offer", "offer timeout"), endpoint);
        }
      }, options.offerTimeoutMs);
      void volume.read().then((level) => {
        if (level !== null && !volumeSeen && !closed && handshake.ready) {
          peer.send({ v: 1, type: "volume", level, revision: volume.revision() });
        }
      }).catch(() => undefined);
    },
    onOffer: markOfferSeen,
  };
  helloTimer = setTimeout(() => {
    if (!handshake.ready) {
      handleControlError(new SignalError("hello_timeout", "hello timeout", true, { handshake: true }), endpoint);
    }
  }, OFFER_TIMEOUT_MS);

  socket.on("data", (chunk: Buffer) => {
    if (closed) {
      return;
    }
    try {
      for (const line of lines.push(chunk)) {
        if (closed) {
          break;
        }
        handle(line);
      }
    } catch (err) {
      handleControlError(err, endpoint);
    }
  });
  socket.on("end", () => {
    if (closed) {
      return;
    }
    try {
      for (const line of lines.finish()) {
        if (closed) {
          break;
        }
        handle(line);
      }
    } catch (err) {
      handleControlError(err, endpoint);
    } finally {
      dispose();
    }
  });
  socket.on("error", () => dispose());
  socket.on("close", dispose);
  socket.on("drain", () => {
    try {
      output.drain();
    } catch {
      dispose();
    }
  });

  return peer;

  function markOfferSeen(): void {
    sawOffer = true;
    if (offerTimer !== undefined) {
      clearTimeout(offerTimer);
      offerTimer = undefined;
    }
  }

  function handle(line: string): void {
    if (closed) {
      return;
    }
    let item: PendingControl;
    try {
      const message = parseMessage(line);
      if (handshake.ready && message.type === "volume") {
        volumeSeen = true;
      }
      if (offerTimer !== undefined && message.type === "offer") {
        markOfferSeen();
      }
      item = { message };
    } catch (error) {
      item = { error };
    }
    queueControlMessage(pending, item, tail);
    pump();
  }

  function pump(): void {
    if (closed || handling) {
      return;
    }
    const item = shiftControlMessage(pending, tail);
    if (item === undefined) {
      return;
    }
    handling = true;
    void dispatchControlItem(item, endpoint).then(
      () => {
        handling = false;
        pump();
      },
      () => {
        handling = false;
        peer.close();
      },
    );
  }

  function dispose(): void {
    if (closed) {
      return;
    }
    closed = true;
    pending.length = 0;
    tail.volume = false;
    output.close();
    if (helloTimer !== undefined) {
      clearTimeout(helloTimer);
      helloTimer = undefined;
    }
    if (offerTimer !== undefined) {
      clearTimeout(offerTimer);
      offerTimer = undefined;
    }
    options.onDispose(peer);
    engine.drop(peer);
    socket.destroy();
  }
}
