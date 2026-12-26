#!/bin/bash
# SPDX-License-Identifier: GPL-3.0-or-later
# The Snapmaker U1 on Kiln OS for the page: public/klippy/u1-kiln.zip (git-
# ignored), the OS build "Kiln OS" (the U1's default). Everything comes out
# of the U1's Kiln OS image (kiln-yocto, meta-snapmakeru1), so the page
# runs what the printer would: its klippy, its config (/usr/share/kiln/
# klipper, the starting printer.cfg from /usr/share/kiln/defaults), its
# device.json, and its firmware for the five boards (public/fw/u1-kiln-
# main.bin, u1-kiln-head.bin). Only the main board's serial port changes
# (stage_u1.sh, which stages it as it stages Snapmaker's).
#
# And, into an image that lets another tag reader take over (an option to
# turn fm175xx_reader off, filament_detect/set: none has yet), LaneTag for
# Klipper (lanetag-klipper, LANETAG=<checkout>, default
# ~/workspace/lanetag-klipper; src/peripherals.ts U1_LANETAG) where Kiln OS keeps its plugins, with this
# simulator's entry point in klippy's extras (py/kiln_lanetag.py, its
# snapmaker_u1 platform). It runs when the page's Peripherals card picks it
# for Filament Detection: the card's kiln-sim-peripherals.cfg beside
# printer.cfg then holds [lanetag_klipper] and Kiln's own reader off.
#
# usage: py/u1/stage_u1_kiln.sh <Kiln OS image: .squashfs, or it unpacked>
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
SIM=$(cd "$HERE/../.." && pwd)
IMG=$1
W=$(mktemp -d)
trap 'rm -rf "$W"' EXIT
if [ -d "$IMG" ]; then
    I=$(cd "$IMG" && pwd)
else
    I=$W/image
    unsquashfs -q -n -d "$I" "$IMG" usr/lib/klipper/klippy usr/share/kiln etc/kiln-version etc/kiln/device.json >/dev/null
fi
K=$I/usr/share/kiln
for f in usr/lib/klipper/klippy/klippy.py usr/share/kiln/klipper/snapmakeru1/snapmakeru1.cfg \
         usr/share/kiln/defaults/snapmakeru1/printer.cfg usr/share/kiln/mcu/snapmakeru1/main.bin; do
    [ -e "$I/$f" ] || { echo "no /$f in $IMG" >&2; exit 1; }
done
# klippy: as stage_u1.sh reads it
mkdir -p "$W/tree" "$W/config"
cp -rL "$I/usr/lib/klipper/klippy" "$W/tree/klippy"
rm -f "$W/tree/klippy/chelper/c_helper.so"
# (its chelper sources, for server/native/setup.sh)
mkdir -p "$SIM/build/u1-kiln/klippy"
cp -r "$W/tree/klippy/chelper" "$SIM/build/u1-kiln/klippy/"
# the config: the image's files at their places, printer.cfg as the first
# start leaves it, with the Peripherals card's config after it
R=$W/root
mkdir -p "$R/usr/share/kiln" "$R/etc/kiln" "$R/home/klipper/printer_data/gcodes" "$R/home/klipper/printer_data/config"
touch "$R/home/klipper/printer_data/gcodes/.keep" "$R/home/klipper/printer_data/config/.keep"
cp -rL "$K/klipper" "$R/usr/share/kiln/"
[ ! -f "$K/features.json" ] || cp "$K/features.json" "$R/usr/share/kiln/"
[ ! -f "$I/etc/kiln/device.json" ] || cp "$I/etc/kiln/device.json" "$R/etc/kiln/"
{ cat "$K/defaults/snapmakeru1/printer.cfg"
  printf '%s\n' '' '# Kiln simulator: the Peripherals card'"'"'s config (py/u1/stage_u1_kiln.sh)' \
      '[include kiln-sim-peripherals*.cfg]'
} > "$W/config/printer.cfg"
LANETAG=${LANETAG:-$HOME/workspace/lanetag-klipper}
E=$W/tree/klippy/extras
if ! grep -q "'enabled'" "$E/fm175xx_reader.py" || ! grep -q _handle_filament_detect_set "$E/filament_detect.py"; then
    echo "this image has no way to hand the tags to another reader: staged without lanetag-klipper"
elif [ -d "$LANETAG/python/lanetag" ]; then
    P=$R/data/ad5x/plugins/lanetag_klipper
    mkdir -p "$P" "$R/klippy/extras" "$R/home/pyodide"
    (cd "$LANETAG" && find python snapmaker_u1 -name __pycache__ -prune -o -type f -print | cpio -pdm --quiet "$P")
    cp "$HERE/../kiln_lanetag.py" "$R/home/pyodide/"
    # the entry point: this simulator's, in the plugin's folder (klippy's
    # extras/ link to it comes at the first load, as an installer's would)
    printf '%s\n' '# LaneTag for Klipper in the simulator: py/kiln_lanetag.py' \
        'def load_config(config):' '    import kiln_lanetag' \
        "    return kiln_lanetag.load_config(config, 'snapmaker_u1', entry='snapmaker_u1')" \
        > "$P/snapmaker_u1/lanetag_klipper.py"
    cp "$P/snapmaker_u1/lanetag_klipper.py" "$R/klippy/extras/lanetag_klipper.py"
    echo "lanetag-klipper $(sed -n 's/^__version__ = "\(.*\)"/\1/p' "$LANETAG/python/lanetag/__init__.py")"
else
    echo "no lanetag-klipper at $LANETAG: staged without it" >&2
fi
# ff-vds (the Flashforge VDS dryer's plugin) where Kiln OS installs it, for
# the Peripherals card's VDS on a USB to RS-485 adapter: as py/stage.sh does
FFVDS=${FFVDS:-$HOME/workspace/ff-vds}
if [ -d "$FFVDS/python/ffvds" ]; then
    P=$R/data/ad5x/plugins/ff-vds
    mkdir -p "$P" "$R/klippy/extras" "$R/home/pyodide"
    (cd "$FFVDS" && find python -name __pycache__ -prune -o -type f -print | cpio -pdm --quiet "$P")
    cp "$FFVDS/plugin.json" "$FFVDS/ff-vds.cfg" "$P/"
    cp "$HERE/../kiln_ffvds.py" "$R/home/pyodide/"
    printf '%s\n' '# ff-vds in the simulator: py/kiln_ffvds.py' \
        'def load_config(config):' '    import kiln_ffvds' \
        '    return kiln_ffvds.load_config(config)' > "$R/klippy/extras/ff_vds.py"
    echo "ff-vds $(jq -r .version "$FFVDS/plugin.json") from $FFVDS"
else
    echo "no ff-vds at $FFVDS: the VDS has no plugin" >&2
fi
U1_ZIP=u1-kiln.zip CONFIG="$W/config" EXTRA_ROOT="$R" \
    MCU_CFG="$R/usr/share/kiln/klipper/snapmakeru1/snapmakeru1.cfg" "$HERE/stage_u1.sh" "$W/tree"
cp "$K/mcu/snapmakeru1/main.bin" "$SIM/public/fw/u1-kiln-main.bin"
cp "$K/mcu/snapmakeru1/head.bin" "$SIM/public/fw/u1-kiln-head.bin"
# the page's OS build row (py/stage.sh writes the other printers' builds.json)
python3 - "$I/etc/kiln-version" > "$SIM/public/klippy/u1-builds.json" <<'PY'
import json, sys
v = dict(line.strip().split('=', 1) for line in open(sys.argv[1]) if '=' in line)
print(json.dumps({'dev': {'name': v['VERSION'], 'commit': v['COMMIT'][:7], 'printers': ['u1']}}, indent=2))
PY
cat "$SIM/public/klippy/u1-builds.json"
