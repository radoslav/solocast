#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENTRY="$ROOT/dist/node18/server.mjs"
STATIC="$ROOT/dist/node18/static"

cd "$ROOT"
if [[ -d "$STATIC" ]]; then
  cp -a src/server/static/. "$STATIC/"
fi

if [[ ! -f "$ENTRY" || ! -d "$STATIC" ]]; then
  echo "missing dist/node18/server.mjs or dist/node18/static; run bun build:node18" >&2
  exit 1
fi

export RUNTIME=node
export ENTRY
exec "$ROOT/scripts/run-server.sh" "$@"
