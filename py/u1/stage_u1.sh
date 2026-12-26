#!/bin/bash
# SPDX-License-Identifier: GPL-3.0-or-later
# The Snapmaker U1's klippy for the page: public/klippy/u1.zip (git-
# ignored), unpacked at / in place of klippy.zip when the U1 boots its
# stock firmware (Kiln OS: stage_u1_kiln.sh, through this).
#  - klippy: Snapmaker's u1-klipper at its release (2.1.0 here), with its
#    chelper built for Pyodide (build_chelper.sh)
#  - the lockstep glue (greenlet.py, kiln_lockstep.py) and the U1 host's
#    stand-ins in /home/pyodide: py/u1/host (spidev, gpiod), py/u1/pyodide
#    (paho-mqtt with no broker)
#  - config/u1/: Snapmaker's lava/printer.cfg, its MCUs on the page's
#    devices (/dev/kiln the main board, the heads at their USB by-path names)
#  - Pyodide's numpy and cryptography wheels (flow_calibrator,
#    filament_protocol) in public/pyodide/, if they aren't there yet
#
# usage: py/u1/stage_u1.sh [<u1-klipper checkout>]
#        For stage_u1_kiln.sh: U1_ZIP=<name> (default u1.zip), CONFIG=
#        <folder> as config/u1/ in place of lava/'s files, EXTRA_ROOT=
#        <folder> copied over /, MCU_CFG=<its file with the [mcu]s>
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
SIM=$(cd "$HERE/../.." && pwd)
U1=$(cd "${1:-$HOME/workspace/u1-klipper-2.1.0}" && pwd)
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
mkdir -p "$T/klippy" "$T/home/pyodide" "$T/config/u1" "$T/home/lava/printer_data/gcodes"
touch "$T/home/lava/printer_data/gcodes/.keep"
(cd "$U1/klippy" && find . -name __pycache__ -prune -o \( -name '*.py' -o -name '*.cfg' \) -print | cpio -pdm --quiet "$T/klippy")
CH=$(mktemp -d)
CHELPER_OUT=$CH "$SIM/py/build_chelper.sh" "$U1/klippy"
cp "$CH/c_helper.so" "$T/klippy/chelper/"
rm -rf "$CH"
cp "$SIM/py/greenlet.py" "$SIM/py/kiln_lockstep.py" "$SIM/py/kiln_shims.py" "$SIM/py/u1/host/spidev.py" "$SIM/py/u1/host/gpiod.py" "$T/home/pyodide/"
cp -r "$HERE/pyodide/paho" "$HERE/pyodide/pwd.py" "$HERE/pyodide/grp.py" "$HERE/pyodide/kiln_bundle.py" "$T/home/pyodide/"
# the main board on the page's device; the toolheads keep Snapmaker's
# USB names (the page puts their boards at /dev/serial/by-path/..., the
# head machine is a USB CDC device, src/emu/u1world.js U1_HEAD_PATHS)
if [ -n "${CONFIG:-}" ]; then
    cp -r "$CONFIG/." "$T/config/u1/"
else
    cp "$U1/lava/printer.cfg" "$U1/lava/fluidd.cfg" "$U1/lava/xyz_offset_calibration.cfg" "$T/config/u1/"
fi
MCU_CFG=${MCU_CFG:-$T/config/u1/printer.cfg}
sed -i -e 's|^serial: /dev/ttyS6$|serial: /dev/kiln|' "$MCU_CFG"
for d in kiln serial/by-path/platform-xhci-hcd.0.auto-usb-0:1.3:1.0 serial/by-path/platform-xhci-hcd.0.auto-usb-0:1.4:1.0 \
         serial/by-path/platform-xhci-hcd.0.auto-usb-0:1.2:1.0 serial/by-path/platform-xhci-hcd.0.auto-usb-0:1.1:1.0; do
    grep -q "^serial: /dev/$d$" "$MCU_CFG" || { echo "no /dev/$d in $MCU_CFG" >&2; exit 1; }
done
# the factory's bed mesh, where Snapmaker's bed_mesh keeps it
# (snapmaker/bed_mesh_default.json; without it klippy says "Failed to
# decode JSON from profile [default]" and takes printer.cfg's placeholder,
# 12 mm all over): the simulator's bed is flat, so a flat mesh on
# printer.cfg's grid
mkdir -p "$T/config/u1/snapmaker"
python3 - "$T/config/u1/snapmaker/bed_mesh_default.json" <<'PY'
import json, sys
mesh = {"version": 1, "profile": {"points": [[0.0] * 5 for _ in range(5)], "mesh_params": {
    "min_x": 20.0, "max_x": 240.0, "min_y": 20.0, "max_y": 240.0, "x_count": 5, "y_count": 5,
    "mesh_x_pps": 2, "mesh_y_pps": 2, "algo": "lagrange", "tension": 0.2}}}
json.dump(mesh, open(sys.argv[1], "w"))
PY
[ -z "${EXTRA_ROOT:-}" ] || cp -r "$EXTRA_ROOT/." "$T/"
U1_ZIP=${U1_ZIP:-u1.zip}
(cd "$T" && zip -qr "$T.zip" .)
mv -f "$T.zip" "$SIM/public/klippy/$U1_ZIP"
ls -la "$SIM/public/klippy/$U1_ZIP"
# Pyodide's own packages the U1's klippy imports, beside the others
PY=$SIM/public/pyodide
VER=$(jq -r .version "$SIM/node_modules/pyodide/package.json")
for pkg in numpy cryptography six; do
    f=$(jq -r --arg p "$pkg" '.packages[$p].file_name // empty' "$PY/pyodide-lock.json")
    [ -n "$f" ] || continue
    [ -f "$PY/$f" ] || curl -fsSL -o "$PY/$f" "https://cdn.jsdelivr.net/pyodide/v$VER/full/$f"
    echo "pyodide: $f"
done
