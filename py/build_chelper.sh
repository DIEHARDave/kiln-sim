#!/bin/bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Build klippy's C helper (chelper) as a Pyodide side module, for lockstep
# klippy in the page: public/klippy/c_helper.so
#
# usage: py/build_chelper.sh [<klippy dir>]   (default build/klippy/klippy,
#                                              made by qemu/klippy_tree.sh)
# Runs in emscripten/emsdk:5.0.3, the Emscripten Pyodide 314 is built with.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
SIM=$(cd "$HERE/.." && pwd)
KLIPPY=$(cd "${1:-$SIM/build/klippy/klippy}" && pwd)
OUT=${CHELPER_OUT:-$SIM/public/klippy}
mkdir -p "$OUT"
# Every C file of this klippy's chelper but the serial queue and the poll
# reactor (lockstep replaces both): the list changes with Klipper's
# version (v0.14 dropped kin_corexy.c and others)
SRC=$(cd "$KLIPPY/chelper" && ls *.c | grep -v -x -e serialqueue.c -e pollreactor.c | tr '\n' ' ')
docker run --rm -u "$(id -u):$(id -g)" -v "$KLIPPY/chelper:/src:ro" \
    -v "$HERE:/py:ro" -v "$OUT:/out" -w /tmp emscripten/emsdk:5.0.3 bash -c "
    set -e
    export HOME=/tmp
    objs=
    for f in $SRC; do
        extra=
        # its get_monotonic() is replaced (chelper_wasm.c)
        src=/src/\$f
        [ \$f = pyhelper.c ] && extra=\"-Dget_monotonic=chelper_host_monotonic -include unistd.h\"
        if [ \$f = steppersync.c ]; then
            # each stepper's step generation runs inline when started,
            # not on its thread (there are none)
            sed 's/^    se->have_work = 1;\$/    se->bg_result = se_generate_steps(se); se->have_work = 0;/' /src/\$f > steppersync.c
            grep -q 'se->bg_result = se_generate_steps(se); se->have_work = 0;' steppersync.c
            src=steppersync.c
            extra=\"-include kiln_nothreads.h\"
        fi
        emcc -O2 -fPIC \$extra -I/py/include -I/src -c \$src -o \${f%.c}.o
        objs=\"\$objs \${f%.c}.o\"
    done
    # an older Klipper's serialqueue keeps its messages in receive_queue
    sq=
    grep -q 'struct list_head receive_queue;' /src/serialqueue.c && sq=-DKILN_SQ_RECEIVE_QUEUE
    emcc -O2 -fPIC \$sq -I/py/include -I/src -c /py/chelper_wasm.c -o chelper_wasm.o
    emcc -O2 -sSIDE_MODULE=1 -sWASM_BIGINT \$objs chelper_wasm.o -o /out/c_helper.so
"
ls -la "$OUT/c_helper.so"
