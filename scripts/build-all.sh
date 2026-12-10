#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

echo "==> TypeScript"
bun run build
bun run build:node18

echo "==> Go"
make -C "$ROOT/golang" build

if false; then
  echo "==> Android"
  (
    cd "$ROOT/android"
    flutter pub get
    flutter build apk
    flutter install --release
  )
fi

echo "==> Build complete"
