#!/usr/bin/env bash
set -euo pipefail

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)

if [[ -f "$ROOT/.emsdk/emsdk_env.sh" ]]; then
    export EMSDK_QUIET=1
    # shellcheck disable=SC1091
    source "$ROOT/.emsdk/emsdk_env.sh"
elif [[ -n "${EMSDK:-}" && -f "${EMSDK}/emsdk_env.sh" ]]; then
    export EMSDK_QUIET=1
    # shellcheck disable=SC1091
    source "${EMSDK}/emsdk_env.sh"
fi

for tool in emcc em++ emcmake cmake; do
    if ! command -v "$tool" >/dev/null 2>&1; then
        printf 'Missing %s. Activate a project-local emsdk in .emsdk or set EMSDK.\n' "$tool" >&2
        exit 1
    fi
done

export EM_CACHE="${EM_CACHE:-$ROOT/.cache}"
BUILD_DIR="$ROOT/.build"
OPUS_BUILD_DIR="$BUILD_DIR/opus"
STAGE_DIR="$BUILD_DIR/bindings"
mkdir -p "$OPUS_BUILD_DIR" "$STAGE_DIR" "$EM_CACHE"

emcmake cmake \
    -S "$ROOT/opus-native" \
    -B "$OPUS_BUILD_DIR" \
    -DCMAKE_BUILD_TYPE=Release \
    -DBUILD_SHARED_LIBS=OFF \
    -DBUILD_TESTING=OFF \
    -DOPUS_BUILD_SHARED_LIBRARY=OFF \
    -DOPUS_BUILD_PROGRAMS=OFF \
    -DOPUS_BUILD_TESTING=OFF \
    -DOPUS_DISABLE_INTRINSICS=ON \
    -DOPUS_STACK_PROTECTOR=OFF \
    -DOPUS_FORTIFY_SOURCE=OFF \
    -DOPUS_INSTALL_PKG_CONFIG_MODULE=OFF \
    -DOPUS_INSTALL_CMAKE_CONFIG_MODULE=OFF
cmake --build "$OPUS_BUILD_DIR" --parallel 2

EMCC_OPTS=(
    -Wall
    -O3
    -flto
    --closure 1
    -s ALLOW_MEMORY_GROWTH=1
    -s NO_FILESYSTEM=1
    -s "EXPORTED_RUNTIME_METHODS=['setValue','getValue']"
    -s "EXPORTED_FUNCTIONS=['_malloc','_opus_strerror','_free']"
    -s MODULARIZE=1
    -s NODEJS_CATCH_EXIT=0
    -s NODEJS_CATCH_REJECTION=0
)
SOURCE="$ROOT/src/opusscript_encoder.cpp"
LIBOPUS="$OPUS_BUILD_DIR/libopus.a"

em++ "${EMCC_OPTS[@]}" \
    -s WASM=1 \
    -s WASM_ASYNC_COMPILATION=0 \
    -s WASM_BIGINT=1 \
    --bind \
    -o "$STAGE_DIR/opusscript_native_wasm.js" \
    "$SOURCE" "$LIBOPUS"

em++ "${EMCC_OPTS[@]}" \
    -s WASM=0 \
    -s WASM_ASYNC_COMPILATION=0 \
    --memory-init-file 0 \
    --bind \
    -o "$STAGE_DIR/opusscript_native_nasm.js" \
    "$SOURCE" "$LIBOPUS"

cp "$STAGE_DIR/opusscript_native_wasm.js" "$ROOT/build/opusscript_native_wasm.js"
cp "$STAGE_DIR/opusscript_native_wasm.wasm" "$ROOT/build/opusscript_native_wasm.wasm"
cp "$STAGE_DIR/opusscript_native_nasm.js" "$ROOT/build/opusscript_native_nasm.js"
cp "$ROOT/opus-native/COPYING" "$ROOT/build/COPYING.libopus"

printf 'Built real Opus WASM and JS fallback artifacts in %s/build\n' "$ROOT"
