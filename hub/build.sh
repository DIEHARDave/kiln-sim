#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-or-later
# Builds the LaneTag Hub's multiplexer core (lanetag-hub's src/mux.cpp)
# into public/hub/lanetag-hub.wasm for the Peripherals card's hub.
#
#   source ~/.local/emsdk/emsdk_env.sh
#   LANETAG_HUB=~/workspace/lanetag-hub hub/build.sh
#
# LANETAG_HUB is a lanetag-hub checkout (or a copy with a COMMIT file
# naming its commit). Uses emcc (Emscripten 4.x or later) if it is on
# PATH, else the emscripten/emsdk Docker image (EMSDK_IMAGE).
set -eu
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(dirname "$HERE")
SRC=${LANETAG_HUB:-$HOME/workspace/lanetag-hub}
OUT=$ROOT/public/hub
[ -f "$SRC/src/mux.cpp" ] || { echo "no lanetag-hub at $SRC (set LANETAG_HUB)" >&2; exit 1; }
mkdir -p "$OUT"
if command -v emcc >/dev/null; then
    EMCC="emcc"
else
    SRC=$(cd "$SRC" && pwd)
    EMCC="docker run --rm -u $(id -u):$(id -g) -v $SRC:$SRC:ro -v $ROOT:$ROOT ${EMSDK_IMAGE:-emscripten/emsdk:5.0.3} emcc"
fi
$EMCC -O2 -std=c++17 -I"$SRC/src" "$SRC/src/mux.cpp" "$HERE/hub_wasm.cpp" \
    -sSTANDALONE_WASM --no-entry -sALLOW_MEMORY_GROWTH=1 -sERROR_ON_UNDEFINED_SYMBOLS=0 \
    -o "$OUT/lanetag-hub.wasm"
if [ -f "$SRC/COMMIT" ]; then commit=$(cat "$SRC/COMMIT")
else commit=$(git -C "$SRC" rev-parse --short HEAD); fi
version=$(sed -n 's/.*LANETAG_HUB_VERSION "\(.*\)".*/\1/p' "$SRC/src/version.h")
printf '{"version":"%s","commit":"%s"}\n' "$version" "$commit" > "$OUT/lanetag-hub.json"
echo "lanetag-hub $version ($commit): $(wc -c < "$OUT/lanetag-hub.wasm") bytes"
