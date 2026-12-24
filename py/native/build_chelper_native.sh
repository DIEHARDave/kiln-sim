#!/bin/bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Klippy's C helper for lockstep klippy under CPython on the server
# (py/native/kiln_native.py): the same sources and changes as the page's
# (py/build_chelper.sh), built with the host's gcc as a shared library.
#
# usage: py/native/build_chelper_native.sh <klippy dir> [<out dir>]
#        (out: <klippy dir>/chelper, as c_helper.so)
# (not py/include: its sys/ and linux/ headers are for Emscripten)
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
PY=$(cd "$HERE/.." && pwd)
KLIPPY=$(cd "$1" && pwd)
OUT=$(mkdir -p "${2:-$KLIPPY/chelper}" && cd "${2:-$KLIPPY/chelper}" && pwd)
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
cd "$T"
SRC=$(cd "$KLIPPY/chelper" && ls *.c | grep -v -x -e serialqueue.c -e pollreactor.c)
objs=
for f in $SRC; do
    extra=
    src=$KLIPPY/chelper/$f
    [ "$f" = pyhelper.c ] && extra="-Dget_monotonic=chelper_host_monotonic -include unistd.h"
    if [ "$f" = steppersync.c ]; then
        sed 's/^    se->have_work = 1;$/    se->bg_result = se_generate_steps(se); se->have_work = 0;/' "$src" > steppersync.c
        grep -q 'se->bg_result = se_generate_steps(se); se->have_work = 0;' steppersync.c
        src=steppersync.c
        extra="-include $PY/include/kiln_nothreads.h"
    fi
    gcc -O2 -fPIC -w $extra -I"$KLIPPY/chelper" -c "$src" -o "${f%.c}.o"
    objs="$objs ${f%.c}.o"
done
sq=
grep -q 'struct list_head receive_queue;' "$KLIPPY/chelper/serialqueue.c" && sq=-DKILN_SQ_RECEIVE_QUEUE
gcc -O2 -fPIC -w $sq -I"$KLIPPY/chelper" -c "$PY/chelper_wasm.c" -o chelper_wasm.o
mkdir -p "$OUT"
gcc -shared $objs chelper_wasm.o -lm -o "$OUT/c_helper.so"
ls -la "$OUT/c_helper.so"
