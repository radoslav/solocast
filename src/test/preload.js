import { plugin } from "bun";
import { fileURLToPath } from "node:url";

if (typeof Bun === "undefined") {
  throw new Error("test preload must run on Bun");
}

const shim = fileURLToPath(new URL("./bun-vitest-shim.js", import.meta.url));

plugin({
  name: "vitest-as-bun-test",
  setup(build) {
    build.onResolve({ filter: /^vitest$/ }, () => ({ path: shim }));
  },
});
