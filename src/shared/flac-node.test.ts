import { spawnSync } from "node:child_process";
import { expect, test } from "vitest";

test("a failed WASM initialization rejects cleanly and can be retried", () => {
  const script = `
    const original = WebAssembly.instantiate;
    WebAssembly.instantiate = async () => { throw new Error("forced WASM failure"); };
    const { loadNodeFlac } = await import("./src/shared/flac-node.ts");
    let first = "";
    try { await loadNodeFlac(); } catch (error) { first = error.message; }
    WebAssembly.instantiate = original;
    const flac = await loadNodeFlac();
    console.log(JSON.stringify({ first, retry: flac.isReady() }));
  `;
  const result = spawnSync("bun", ["-e", script], {
    cwd: new URL("../..", import.meta.url),
    encoding: "utf8",
    timeout: 15_000,
  });
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({ first: "forced WASM failure", retry: true });
});
