import { createConnection, createServer } from "node:net";
import type { Server, Socket } from "node:net";
import type { SignalWriter } from "./protocol.ts";

export type TcpSocket = SignalWriter;

export type TcpHandlers = {
  open?(socket: TcpSocket): void;
  data(socket: TcpSocket, chunk: Buffer): void;
  close(socket: TcpSocket): void;
  error(socket: TcpSocket, err: Error): void;
};

export type ListeningTcp = {
  port: number;
  stop(): Promise<void>;
};

export function listenTcp(
  hostname: string,
  port: number,
  handlers: TcpHandlers,
): Promise<ListeningTcp> {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("data", (chunk: Buffer) => {
      handlers.data(socket, chunk);
    });
    socket.on("close", () => {
      sockets.delete(socket);
      handlers.close(socket);
    });
    socket.on("error", (err: Error) => {
      handlers.error(socket, err);
    });
    handlers.open?.(socket);
  });
  return new Promise((resolve, reject) => {
    const onError = (err: Error) => {
      reject(err);
    };
    server.once("error", onError);
    server.listen(port, hostname, () => {
      server.off("error", onError);
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        reject(new Error("missing port"));
        return;
      }
      resolve({
        port: address.port,
        stop: () => stopServer(server, sockets),
      });
    });
  });
}

async function stopServer(server: Server, sockets: Set<Socket>): Promise<void> {
  for (const socket of [...sockets]) {
    socket.destroy();
  }
  if (!server.listening) {
    return;
  }
  await new Promise<void>((resolve, reject) => {
    server.close((err) => {
      if (err && !isNotRunning(err)) {
        reject(err);
        return;
      }
      resolve();
    });
  });
}

function isNotRunning(err: Error): boolean {
  return (err as NodeJS.ErrnoException).code === "ERR_SERVER_NOT_RUNNING";
}

export function connectTcp(
  hostname: string,
  port: number,
  handlers: Omit<TcpHandlers, "open">,
  options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<Socket> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(abortError());
      return;
    }
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const socket = createConnection({ host: hostname, port });
    const cleanup = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      options.signal?.removeEventListener("abort", onAbort);
    };
    const fail = (error: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      socket.destroy();
      reject(error);
    };
    const onAbort = () => fail(abortError());
    options.signal?.addEventListener("abort", onAbort, { once: true });
    if (options.timeoutMs !== undefined) {
      timer = setTimeout(() => fail(new Error("connect timeout")), options.timeoutMs);
    }
    socket.on("connect", () => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve(socket);
    });
    socket.on("data", (chunk: Buffer) => {
      handlers.data(socket, chunk);
    });
    socket.on("close", () => {
      if (!settled) {
        fail(new Error("connection closed"));
        return;
      }
      handlers.close(socket);
    });
    socket.on("error", (err: Error) => {
      if (!settled) {
        fail(err);
        return;
      }
      handlers.error(socket, err);
    });
  });
}

function abortError(): Error {
  return Object.assign(new Error("aborted"), { name: "AbortError", code: "aborted" });
}
