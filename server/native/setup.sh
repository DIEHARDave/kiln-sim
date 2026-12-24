#!/bin/bash
# Set up the U1 on native boards (server/native/README.md) in DIR:
#  - venv: klippy's Python (cffi, greenlet, jinja2, numpy, cryptography)
#  - root-<build>: the page's klippy bundle (public/klippy/u1.zip,
#    u1-paxx.zip) unpacked, with the native chelper and this checkout's
#    lockstep glue; its absolute paths (/home/lava) moved into it
# usage: server/native/setup.sh [DIR] [U1_KLIPPER]
#        (DIR default /data/dev/kiln/u1native; U1_KLIPPER: Snapmaker's
#        u1-klipper checkout, for its chelper sources)
set -euo pipefail
SIM=$(cd "$(dirname "$0")/../.." && pwd)
D=${1:-/data/dev/kiln/u1native}
U1=${2:-$HOME/workspace/u1-klipper-2.1.0}
mkdir -p "$D"
if [ ! -x "$D/venv/bin/python" ]; then
    python3 -m venv "$D/venv"
    "$D/venv/bin/pip" -q install cffi greenlet jinja2 numpy cryptography pyserial
fi
for b in u1 u1-paxx; do
    z=$SIM/public/klippy/$b.zip
    [ -f "$z" ] || { echo "no $z (py/u1/stage_u1*.sh)"; continue; }
    rm -rf "$D/root-$b"
    mkdir -p "$D/root-$b"
    (cd "$D/root-$b" && unzip -q "$z")
    rm -f "$D/root-$b/klippy/chelper/c_helper.so"
    "$SIM/py/native/build_chelper_native.sh" "$U1/klippy" "$D/root-$b/klippy/chelper" >/dev/null
    cp "$SIM/py/kiln_lockstep.py" "$SIM/py/kiln_shims.py" "$D/root-$b/home/pyodide/"
    # the bundle's own paths (the page's file system has it at /) in the root
    grep -rlI /home/lava "$D/root-$b/klippy" "$D/root-$b/config" | xargs -r sed -i "s|/home/lava|$D/root-$b/home/lava|g"
    echo "$D/root-$b"
done
