#!/bin/bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Kiln's HelixScreen for the browser, from source: upstream HelixScreen at
# the version Kiln OS pins, Kiln's patches for the Creator 5 image (in the
# order Buildroot applies them: shared, then creator5), then this folder's
# patches (the WebAssembly port: helix/patches/), built with Emscripten.
# The result is what py/stage_helix.sh (HELIX=build/helix-src) stages and the release carries
# (helix/RELEASE).
#
# Needs: git, python3 (with a venv for cmake/ninja), make, a host C++
# compiler (HelixScreen's own generators), emsdk (EMSDK, default
# ~/.local/emsdk) with the version in helix/EMSDK_VERSION.
#
# usage: [WORK=<dir>] [KILN=<Kiln OS checkout at KILN_REV>] helix/build.sh
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
. "$HERE/SOURCES"
WORK=${WORK:-$HERE/../build/helix-src}
KILN=${KILN:-$HOME/workspace/kiln-c5-dl}
EMSDK=${EMSDK:-$HOME/.local/emsdk}

if [ ! -d "$WORK/.git" ]; then
	git clone --depth 1 --branch "$HELIX_VERSION" "$HELIX_REPO" "$WORK"
	git -C "$WORK" submodule update --init --depth 1
fi
cd "$WORK"
git -C "$KILN" cat-file -e "$KILN_REV^{commit}" || {
	echo "Kiln checkout $KILN lacks $KILN_REV (fetch $KILN_REPO)" >&2
	exit 1
}
if [ ! -f .kiln-sim-patched ]; then
	for dir in shared creator5; do
		for p in $(git -C "$KILN" ls-tree --name-only "$KILN_REV" "buildroot/patches/$dir/helixscreen/" | sort); do
			git -C "$KILN" show "$KILN_REV:$p" | patch -p1 --no-backup-if-mismatch -s
		done
	done
	# HelixScreen's own submodule patches and generated files (host tools)
	make apply-patches translation-packs build/generated/contributors.h
	for p in "$HERE"/patches/*.patch; do
		patch -p1 --no-backup-if-mismatch -s < "$p"
	done
	patch -d lib/lvgl -p1 --no-backup-if-mismatch -s < wasm/lvgl-sdl-mouse-emscripten.patch
	patch -d lib/libhv -p1 --no-backup-if-mismatch -s < wasm/libhv-wasm-http.patch
	touch .kiln-sim-patched
fi

# shellcheck disable=SC1091
source "$EMSDK/emsdk_env.sh" >/dev/null
[ -d .venv ] || { python3 -m venv .venv && .venv/bin/pip -q install cmake ninja; }
export PATH=$PWD/.venv/bin:$PATH
emcmake cmake -S wasm -B build/wasm -G Ninja -DCMAKE_BUILD_TYPE=Release
cmake --build build/wasm -j"${JOBS:-16}"
echo "built: $WORK/build/wasm/helix-screen.{mjs,wasm}"
