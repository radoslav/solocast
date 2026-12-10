import { defineConfig, type Plugin } from "vitest/config";

function resolveTsExtension(): Plugin {
  return {
    name: "resolve-ts-extension",
    enforce: "pre",
    async resolveId(source, importer, options) {
      if (!importer || !source.startsWith(".") || !source.endsWith(".ts")) {
        return;
      }
      return this.resolve(source.slice(0, -3), importer, { ...options, skipSelf: true });
    },
  };
}

export default defineConfig({
  plugins: [resolveTsExtension()],
  test: {
    environment: "node",
    pool: "forks",
    fileParallelism: false,
    maxWorkers: 1,
    testTimeout: 10_000,
  },
});
