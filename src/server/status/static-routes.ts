import { createReadStream, existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { serveStatic } from "@hono/node-server/serve-static";
import { createStreamBody } from "@hono/node-server/utils/stream";
import type { Hono } from "hono";

export function staticRoot(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const bundled = join(here, "static");
  if (existsSync(bundled)) {
    return bundled;
  }
  return join(here, "..", "static");
}

export function registerStaticRoutes(app: Hono, root: string): void {
  app.get("/app-release.apk", async (c) => {
    const file = join(root, "app-release.apk");
    let size: number;
    try {
      size = (await stat(file)).size;
    } catch {
      return c.json({ v: 1, type: "error", code: "apk_unavailable", fatal: false, message: "apk not found" }, 404);
    }
    const body = createStreamBody(createReadStream(file));
    return c.body(body, 200, {
      "Content-Type": "application/vnd.android.package-archive",
      "Content-Disposition": 'attachment; filename="app-release.apk"',
      "Content-Length": String(size),
    });
  });
  app.use("/libflac.min.wasm.wasm", async (c, next) => {
    await next();
    c.res.headers.set("content-type", "application/wasm");
  });
  app.use("*", serveStatic({ root }));
}
