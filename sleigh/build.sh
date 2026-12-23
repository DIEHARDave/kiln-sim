#!/usr/bin/env bash
# Builds the game (kilnos-labs/kiln-sleigh at SOURCE's commit) for the page:
# sleigh/dist/sleigh.mjs and sleigh.wasm, kept in the repository.
#   sleigh/build.sh [CHECKOUT]     (default: a clone in build/kiln-sleigh)
# Needs emcc (Emscripten 4.x: source ~/.local/emsdk/emsdk_env.sh).
#
# Copyright (C) 2026  Hunter Laux
# SPDX-License-Identifier: GPL-2.0-or-later
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
COMMIT=$(sed -n 's/^commit //p' "$HERE/SOURCE")
SRC=${1:-$HERE/../build/kiln-sleigh}
if [ ! -d "$SRC" ]; then
    git clone -q https://github.com/kilnos-labs/kiln-sleigh.git "$SRC"
    git -C "$SRC" checkout -q "$COMMIT"
fi
[ "$(git -C "$SRC" rev-parse HEAD)" = "$COMMIT" ] || { echo "$SRC is not at $COMMIT" >&2; exit 1; }
[ -z "$(git -C "$SRC" status --porcelain --untracked-files=no)" ] || { echo "$SRC has changes" >&2; exit 1; }

# The game's own Makefile, on a copy whose web server is the page's
W=$HERE/../build/sleigh-wasm
rm -rf "$W" && mkdir -p "$W" "$HERE/dist"
cp -r "$SRC/source/game" "$W/game"
cp -r "$SRC/source/upstream" "$W/upstream"
# Left out: the web server, the printer's framebuffer and its network address
# (sl_net_page.c has what the game calls of them)
rm "$W"/game/src/sl_{net,screen,addr}.c
cp "$HERE/sl_net_page.c" "$W/game/src/"
printf 'include Makefile\nobjs: $(OBJ)\n' > "$W/game/objs.mk"
make -s -C "$W/game" -f objs.mk -j8 CC=emcc CFLAGS="-Os -I$HERE/include" build/engine/.stamp
make -s -C "$W/game" -f objs.mk -j8 CC=emcc CFLAGS="-Os -I$HERE/include" objs
# Asyncify: the engine waits inside its loops (emscripten_sleep), in every
# browser. The settings and saved games go to the browser's IndexedDB (IDBFS)
emcc -Os "$W"/game/build/o/*.o -o "$HERE/dist/sleigh.mjs" \
    -sASYNCIFY -sASYNCIFY_STACK_SIZE=65536 -sMODULARIZE -sEXPORT_ES6 -sENVIRONMENT=web \
    -sINITIAL_MEMORY=64MB -sSTACK_SIZE=1MB -sEXIT_RUNTIME -sINVOKE_RUN=0 -sFORCE_FILESYSTEM -lidbfs.js \
    -sEXPORTED_RUNTIME_METHODS=FS,IDBFS,callMain,HEAPU8,ccall -sEXPORTED_FUNCTIONS=_main
{
    echo "sleigh.mjs, sleigh.wasm: built by sleigh/build.sh"
    echo "source: https://github.com/kilnos-labs/kiln-sleigh $COMMIT, source/game and source/upstream,"
    echo "        with sleigh/sl_net_page.c in place of sl_net.c, sl_screen.c and sl_addr.c"
    echo "compiler: $(emcc --version | head -1)"
    echo "license: GPL-2.0 (the game's gpl-2.0.txt)"
} > "$HERE/dist/BUILD.txt"
ls -l "$HERE/dist"
