#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TARGET_DIR="$ROOT/src/server/static"
TARGET="$TARGET_DIR/app-release.apk"
TEMP="$TARGET_DIR/app-release.apk.tmp"

cleanup() {
  rm -f "$TEMP"
}
trap cleanup EXIT

cd "$ROOT/android"
flutter pub get
flutter build apk --release

cp "$ROOT/android/build/app/outputs/flutter-apk/app-release.apk" "$TEMP"
mv "$TEMP" "$TARGET"
