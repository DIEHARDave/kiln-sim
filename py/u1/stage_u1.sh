#!/bin/bash
# SPDX-License-Identifier: GPL-3.0-or-later
# The Snapmaker U1's klippy for the page: public/klippy/u1.zip (git-
# ignored), unpacked at / in place of klippy.zip when the U1 boots.
#  - klippy: Snapmaker's u1-klipper at its release (2.1.0 here), with its
#    chelper built for Pyodide (build_chelper.sh)
#  - the lockstep glue (greenlet.py, kiln_lockstep.py) and the U1 host's
#    stand-ins in /home/pyodide: py/u1/host (spidev, gpiod), py/u1/pyodide
#    (paho-mqtt with no broker)
#  - config/u1/: Snapmaker's lava/printer.cfg, its MCUs on the page's
#    devices (/dev/kiln the main board, /dev/kiln-u1-e0..3 the heads)
#  - Pyodide's numpy and cryptography wheels (flow_calibrator,
#    filament_protocol) in public/pyodide/, if they aren't there yet
#
# usage: py/u1/stage_u1.sh [<u1-klipper checkout>]
#        U1_ZIP=<name> (default u1.zip), EXTRA_CONFIG=<folder> copied into
#        config/u1/ (stage_u1_paxx.sh: PAXX's extended/)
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
# the MCUs on the page's devices, at the host link's baud
sed -e 's|^serial: /dev/ttyS6$|serial: /dev/kiln|' \
    -e 's|^serial: /dev/serial/by-path/platform-xhci-hcd.0.auto-usb-0:1.3:1.0$|serial: /dev/kiln-u1-e0\nbaud: 921600|' \
    -e 's|^serial: /dev/serial/by-path/platform-xhci-hcd.0.auto-usb-0:1.4:1.0$|serial: /dev/kiln-u1-e1\nbaud: 921600|' \
    -e 's|^serial: /dev/serial/by-path/platform-xhci-hcd.0.auto-usb-0:1.2:1.0$|serial: /dev/kiln-u1-e2\nbaud: 921600|' \
    -e 's|^serial: /dev/serial/by-path/platform-xhci-hcd.0.auto-usb-0:1.1:1.0$|serial: /dev/kiln-u1-e3\nbaud: 921600|' \
    "$U1/lava/printer.cfg" > "$T/config/u1/printer.cfg"
for d in kiln kiln-u1-e0 kiln-u1-e1 kiln-u1-e2 kiln-u1-e3; do
    grep -q "^serial: /dev/$d$" "$T/config/u1/printer.cfg" || { echo "no /dev/$d in printer.cfg" >&2; exit 1; }
done
cp "$U1/lava/fluidd.cfg" "$U1/lava/xyz_offset_calibration.cfg" "$T/config/u1/"
[ -z "${EXTRA_CONFIG:-}" ] || cp -r "$EXTRA_CONFIG" "$T/config/u1/"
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
