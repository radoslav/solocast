#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

mkdir -p dist/node18
bun run build
bun build src/server/main.ts --outdir dist/node18 --entry-naming server.mjs --target node --format esm --packages external --sourcemap=linked --check
bun build src/client/main.ts --outdir dist/node18 --entry-naming client.mjs --target node --format esm --packages external --sourcemap=linked --check
rm -rf dist/node18/static
cp -a src/server/static dist/node18/static
