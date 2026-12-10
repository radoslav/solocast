import type { Context, Hono } from "hono";
import { isVolumeLevel } from "../../shared/protocol.ts";
import { bearerToken, tokenMatches } from "../auth.ts";
import type { Volume } from "../volume.ts";

export function registerVolumeRoutes(app: Hono, volume: Volume | undefined, authToken: string | undefined): void {
  app.get("/volume", async (c) => {
    if (c.req.query("level") !== undefined) {
      return methodNotAllowed(c, "GET, POST");
    }
    return readVolume(c, volume);
  });
  app.get("/volume/:level", (c) => methodNotAllowed(c, "POST"));
  app.post("/volume", async (c) => {
    const unauthorized = requireHttpAuth(c, authToken);
    if (unauthorized) {
      return unauthorized;
    }
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return volumeError(c, 400, "invalid volume");
    }
    const level =
      body && typeof body === "object" && "level" in body
        ? (body as { level: unknown }).level
        : undefined;
    return setVolume(c, volume, isVolumeLevel(level) ? level : null);
  });
}

function requireHttpAuth(c: Context, configured: string | undefined): Response | undefined {
  if (tokenMatches(bearerToken(c.req.header("authorization")), configured)) {
    return undefined;
  }
  c.header("WWW-Authenticate", "Bearer");
  return c.json({ v: 1, type: "error", code: "unauthorized", fatal: false, message: "unauthorized" }, 401);
}

function methodNotAllowed(c: Context, allow: string): Response {
  c.header("Allow", allow);
  return c.json({ v: 1, type: "error", code: "method_not_allowed", fatal: false, message: "method not allowed" }, 405);
}

async function readVolume(
  c: { json: (body: unknown, status?: number) => Response },
  volume: Volume | undefined,
): Promise<Response> {
  if (!volume) {
    return volumeError(c, 503, "volume unavailable");
  }
  try {
    const level = await volume.read();
    if (level === null) {
      const cached = volume.published() ?? volume.cached();
      if (cached === undefined) {
        return volumeError(c, 503, "volume unavailable");
      }
      return c.json({ v: 1, type: "volume", level: cached, revision: volume.revision() });
    }
    return c.json({ v: 1, type: "volume", level, revision: volume.revision() });
  } catch {
    return volumeError(c, 503, "volume unavailable");
  }
}

async function setVolume(
  c: { json: (body: unknown, status?: number) => Response },
  volume: Volume | undefined,
  level: number | null,
): Promise<Response> {
  if (level === null) {
    return volumeError(c, 400, "invalid volume");
  }
  if (!volume) {
    return volumeError(c, 503, "volume unavailable");
  }
  try {
    const revision = volume.revision() + 1;
    await volume.set(level);
    return c.json({ v: 1, type: "volume", level, revision });
  } catch {
    return volumeError(c, 503, "volume unavailable");
  }
}

function volumeError(
  c: { json: (body: unknown, status?: number) => Response },
  status: 400 | 503,
  message: string,
): Response {
  return c.json({ v: 1, type: "error", code: status === 400 ? "invalid_volume" : "volume_unavailable", fatal: false, message }, status);
}
