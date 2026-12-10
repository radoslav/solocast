import { createServer as createHttpsServer } from "node:https";
import { serve, type ServerType } from "@hono/node-server";
import { WebSocketServer } from "ws";
import type { Status } from "./http.ts";
import { MAX_MESSAGE_BYTES } from "../../shared/constants.ts";

const STATUS_PORT = 8080;

export type StatusServer = {
  port: number;
  close(): Promise<void>;
};

export function startStatusServer(options: {
  bind: string;
  port?: number;
  status: Status;
  tls?: { key: string; cert: string };
}): Promise<StatusServer> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let server: ServerType | undefined;
    const fail = (err: unknown) => {
      if (settled) {
        return;
      }
      settled = true;
      server?.close(() => {});
      reject(err instanceof Error ? err : new Error("status failed"));
    };
    try {
      const sockets = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES });
      const tls = options.tls;
      server = serve(
        {
          fetch: options.status.app.fetch,
          hostname: options.bind,
          port: options.port ?? STATUS_PORT,
          websocket: { server: sockets },
          overrideGlobalObjects: false,
          ...(tls
            ? {
                createServer: createHttpsServer,
                serverOptions: { key: tls.key, cert: tls.cert },
              }
            : {}),
        },
        (info) => {
          if (settled) {
            return;
          }
          if (!info || typeof info.port !== "number" || !server) {
            fail(new Error("missing port"));
            return;
          }
          settled = true;
          const listening = server;
          resolve({
            port: info.port,
            close: () => shutdown(listening, options.status),
          });
        },
      );
      server.on("error", fail);
    } catch (err) {
      fail(err);
    }
  });
}

async function shutdown(server: ServerType, status: Status): Promise<void> {
  status.dropClients();
  if ("closeAllConnections" in server && typeof server.closeAllConnections === "function") {
    server.closeAllConnections();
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

function isNotRunning(err: unknown): boolean {
  return err instanceof Error && "code" in err && err.code === "ERR_SERVER_NOT_RUNNING";
}
