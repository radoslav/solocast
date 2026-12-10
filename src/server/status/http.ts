import { Hono } from "hono";
import type { Capabilities } from "../../shared/messages.ts";
import type { Volume } from "../volume.ts";
import { createHub, type StatusHub } from "./ws.ts";
import type { ControlEngine } from "../control.ts";
import { registerStaticRoutes, staticRoot } from "./static-routes.ts";
import { registerVolumeRoutes } from "./volume-routes.ts";
import { registerStatusWebSocket } from "./websocket.ts";

export type Status = {
  app: Hono;
  push(line: string): void;
  dropClients(): void;
};

export type StatusEngine = ControlEngine;

export function createStatus(options?: { volume?: Volume; engine?: StatusEngine; authToken?: string; serverCapabilities?: Capabilities }): Status {
  const hub = createHub();
  const volume = options?.volume;
  const engine = options?.engine;
  if (volume) {
    const published = volume.published() ?? volume.cached();
    if (published !== undefined) {
      hub.setLevel(published, volume.revision());
    }
    volume.subscribeAccepted((level, revision, origin, seq) => {
      hub.volume(level, revision, origin, seq);
    });
    void volume.read().then(
      (level) => {
        if (typeof level === "number") {
          hub.publishInitial(level, volume.revision());
        }
      },
      () => undefined,
    );
  }
  return {
    app: createStatusApp(hub, volume, engine, options?.authToken, options?.serverCapabilities),
    push: (line) => hub.push(line),
    dropClients: () => hub.dropClients(),
  };
}

function createStatusApp(hub: StatusHub, volume: Volume | undefined, engine: StatusEngine | undefined, authToken: string | undefined, serverCapabilities: Capabilities | undefined): Hono {
  const root = staticRoot();
  const app = new Hono();
  registerStaticRoutes(app, root);
  registerVolumeRoutes(app, volume, authToken);
  registerStatusWebSocket(app, { hub, volume, engine, authToken, serverCapabilities });
  return app;
}
