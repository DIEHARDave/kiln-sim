#!/bin/bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Put lockstep klippy's files where the page loads them (public/, git-
# ignored): Pyodide (public/pyodide/), klippy's tree with the glue and the
# configs as one zip, and chelper built for Pyodide (public/klippy/).
#
# usage: py/stage.sh [<klippy dir>]   (default build/klippy/klippy, made by
#                                      qemu/klippy_tree.sh)
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
SIM=$(cd "$HERE/.." && pwd)
KLIPPY=$(cd "${1:-$SIM/build/klippy/klippy}" && pwd)
mkdir -p "$SIM/public/pyodide" "$SIM/public/klippy"
cp "$SIM"/node_modules/pyodide/{pyodide.mjs,pyodide.asm.mjs,pyodide.asm.wasm,python_stdlib.zip,pyodide-lock.json} \
   "$SIM"/node_modules/pyodide/*.whl "$SIM/public/pyodide/"
"$HERE/build_chelper.sh" "$KLIPPY"
# the zip unpacks at / : klippy/..., home/pyodide/*.py, config/*.cfg
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
mkdir -p "$T/klippy" "$T/home/pyodide" "$T/config"
# the printer's data folders Kiln's config names ([virtual_sdcard],
# [save_variables]); the zip keeps a folder only with a file in it
mkdir -p "$T/home/klipper/printer_data/config" "$T/home/klipper/printer_data/gcodes"
touch "$T/home/klipper/printer_data/gcodes/.keep" "$T/home/klipper/printer_data/config/.keep"
# ... and ~/printer_data, where Kiln's T1 power-loss checkpoint goes
mkdir -p "$T/home/pyodide/printer_data" && touch "$T/home/pyodide/printer_data/.keep"
(cd "$KLIPPY" && find . -name __pycache__ -prune -o \( -name '*.py' -o -name '*.cfg' \) -print | cpio -pdm --quiet "$T/klippy")
cp "$SIM/public/klippy/c_helper.so" "$T/klippy/chelper/"
cp "$HERE/greenlet.py" "$HERE/kiln_lockstep.py" "$T/home/pyodide/"
cp "$HERE"/config/*.cfg "$T/config/"
# Kiln OS's own Creator 5 config (config/c5-kiln.cfg, config/kiln/)
python3 "$HERE/kiln_c5_config.py" "${KILN:-$HOME/workspace/kiln-c5-integration3}" "$T/config"
# The Kiln OS builds the page offers (Simulator Settings, Kiln OS build):
# release, Kiln's latest release tag (the tree above: the Creator 5's
# config, its firmware, klippy's extras from qemu/klippy_tree.sh), and dev,
# a development branch (KILN_FLSUN below): the Creator 5's config from it
# in config/dev/, with its extras over klippy's ("# kiln-sim: extras").
# The T1 and V400 are on dev only (no release has them yet). The AD5X
# is on both: its release config in config/release/ (below).
KDEV=${KILN_FLSUN:-$HOME/workspace/kiln-flsunt1}
if [ -d "$KDEV/klipper/creator5" ]; then
    DV=$T/config/dev
    mkdir -p "$DV/kiln-extras"
    python3 "$HERE/kiln_c5_config.py" "$KDEV" "$DV"
    cp "$HERE"/config/c5-kiln-1.7a.cfg "$HERE"/config/c5-kiln-toolchange.cfg "$DV/"
    { echo '# kiln-sim: extras kiln-extras'; cat "$HERE/config/c5-kiln-toolchange-live.cfg"; } \
        > "$DV/c5-kiln-toolchange-live.cfg"
    cp "$KDEV"/klipper/common/extras/*.py "$KDEV"/klipper/creator5/extras/*.py "$DV/kiln-extras/"
fi
jq -n --arg rn "${KILN_RELEASE_NAME:-v1.3.0}" \
      --arg rc "$(git -C "${KILN:-$HOME/workspace/kiln-c5-integration3}" rev-parse --short HEAD 2>/dev/null || true)" \
      --arg dn "${KILN_DEV_NAME:-flsunt1}" --arg dc "$(cat "$KDEV/COMMIT" 2>/dev/null || true)" \
      '{release: {name: $rn, commit: $rc, printers: ["creator5pro"]},
        dev: {name: $dn, commit: $dc, printers: ["creator5pro", "flsunt1", "flsunv400", "ad5x"]}}
       | .release.printers += ["ad5x"]' \
      > "$SIM/public/klippy/builds.json"
# The V400's accelerometer board (emulated: qemu/hw/arm/kiln_adxl.c): Kiln
# OS's firmware for it and its flashing tool, where the image has them, and
# the image's settings. KILN_ADXL_FW: a build's klipper.bin, klipper.dict,
# ramflash.bin and shim.bin (kiln-flsun-mcu's mcu/adxl/). FLSun's own
# firmware, which a board comes with, is a dump of a real one (128 KB:
# KILN_ADXL_FLASH), copied to public/fw/v400-adxl-flash.bin. Without the
# two the board is Klipper's code in WebAssembly, already set up.
AFWD=${KILN_ADXL_FW-$HOME/workspace/kiln-adxl-fw}
MCUP=$KDEV/buildroot/package/kiln-flsun-mcu/src
unset KILN_ADXL_FW
mkdir -p "$SIM/public/fw"
if [ -n "$AFWD" ] && [ -f "$AFWD/klipper.bin" ] && [ -f "$MCUP/kiln_flsun_adxl.py" ]; then
    export KILN_ADXL_FW=$AFWD
    L=$T/usr/lib/kiln-flsun-mcu
    mkdir -p "$L/mcu/adxl" "$L/mcu/firmware" "$T/data/ad5x"
    cp "$MCUP/kiln_flsun_adxl.py" "$L/"
    cp "$AFWD"/{klipper.bin,klipper.dict,ramflash.bin,shim.bin} "$L/mcu/adxl/"
    cp "$KDEV/buildroot/board/flsunv400/t1-mcu.conf" "$T/data/ad5x/"
    # the mainboard here runs this simulator's build (t1-flash.bin), which
    # stands for the one Kiln OS ships: no prompt to flash it
    python3 - "$SIM/public/fw/t1-flash.bin" "$L/mcu/firmware/klipper.dict" <<'PY'
import json, sys, zlib
image, version = open(sys.argv[1], 'rb').read(), None
for i in range(len(image) - 1):
    if image[i] == 0x78 and image[i + 1] in (0x01, 0x9c, 0xda):
        try:
            version = json.loads(zlib.decompressobj().decompress(image[i:]))['version']
        except (zlib.error, ValueError, KeyError, TypeError):
            continue
json.dump({'version': version}, open(sys.argv[2], 'w'))
PY
    cp "$HERE/kiln_adxl.py" "$T/home/pyodide/"
    FLASH=${KILN_ADXL_FLASH:-$AFWD/stock.bin}
    if [ -f "$FLASH" ]; then cp "$FLASH" "$SIM/public/fw/v400-adxl-flash.bin"; fi
    echo "V400 accelerometer board: Kiln's firmware from $AFWD"
else
    echo "no accelerometer firmware (${AFWD:-off}) or tool in $KDEV: the V400's board comes set up"
    rm -f "$SIM/public/fw/v400-adxl-flash.bin"
fi
# Kiln OS's FLSun T1 and V400 configs (config/t1-kiln.cfg, v400-kiln.cfg,
# config/kiln-flsun/), from a Kiln OS tree with the FLSun printers
python3 "$HERE/kiln_flsun_config.py" "${KILN_FLSUN:-$HOME/workspace/kiln-flsunt1}" "$T/config"
# Kiln OS's Flashforge AD5X config (config/ad5x-kiln.cfg, config/kiln-ad5x/),
# from the same tree
python3 "$HERE/kiln_ad5x_config.py" "${KILN_FLSUN:-$HOME/workspace/kiln-flsunt1}" "$T/config"
# ... and the release's (Kiln OS has had the AD5X since its first one):
# config/release/ad5x-kiln.cfg, config/release/kiln-ad5x/
mkdir -p "$T/config/release"
python3 "$HERE/kiln_ad5x_config.py" "${KILN:-$HOME/workspace/kiln-c5-integration3}" "$T/config/release"
# LaneTag for Klipper (lanetag-klipper), where Kiln OS installs the
# plugin, for the Peripherals card's card reader: its package as it is,
# and this simulator's entry point (py/kiln_lanetag.py) in klippy's extras
# Sleigh the Demons (kilnos-labs/kiln-sleigh), where Kiln OS installs the
# plugin: its macros (the Peripherals card includes them); its Moonraker
# part and game are in server/
SLEIGH=${SLEIGH:-$HOME/workspace/kiln-sleigh}
if [ -f "$SLEIGH/plugin.cfg" ]; then
    mkdir -p "$T/data/ad5x/plugins/sleigh"
    cp "$SLEIGH/plugin.cfg" "$SLEIGH/plugin.json" "$T/data/ad5x/plugins/sleigh/"
    echo "sleigh $(jq -r .version "$SLEIGH/plugin.json") from $SLEIGH"
else
    echo "no kiln-sleigh at $SLEIGH: Sleigh the Demons has no macros"
fi
LANETAG=${LANETAG:-$HOME/workspace/lanetag-klipper}
if [ -d "$LANETAG/python/lanetag" ]; then
    P=$T/data/ad5x/plugins/lanetag_klipper
    mkdir -p "$P"
    (cd "$LANETAG" && find python -name __pycache__ -prune -o -type f -print | cpio -pdm --quiet "$P")
    cp "$LANETAG/plugin.json" "$LANETAG/lanetag_klipper.cfg" "$P/"
    cp "$HERE/kiln_lanetag.py" "$HERE/kiln_ble.py" "$T/home/pyodide/"
    printf '%s\n' '# LaneTag for Klipper in the simulator: py/kiln_lanetag.py' \
        'def load_config(config):' '    import kiln_lanetag' \
        '    return kiln_lanetag.load_config(config)' > "$T/klippy/extras/lanetag_klipper.py"
    echo "lanetag-klipper $(jq -r .version "$LANETAG/plugin.json") from $LANETAG"
else
    echo "no lanetag-klipper at $LANETAG: the card reader has no plugin"
fi
# ff-vds (the Flashforge VDS dryer's plugin), where Kiln OS installs it,
# for the Peripherals card's VDS: its package as it is, and this
# simulator's entry point (py/kiln_ffvds.py) in klippy's extras
FFVDS=${FFVDS:-$HOME/workspace/ff-vds}
if [ -d "$FFVDS/python/ffvds" ]; then
    P=$T/data/ad5x/plugins/ff-vds
    mkdir -p "$P"
    (cd "$FFVDS" && find python -name __pycache__ -prune -o -type f -print | cpio -pdm --quiet "$P")
    cp "$FFVDS/plugin.json" "$FFVDS/ff-vds.cfg" "$P/"
    cp "$HERE/kiln_ffvds.py" "$T/home/pyodide/"
    printf '%s\n' '# ff-vds in the simulator: py/kiln_ffvds.py' \
        'def load_config(config):' '    import kiln_ffvds' \
        '    return kiln_ffvds.load_config(config)' > "$T/klippy/extras/ff_vds.py"
    echo "ff-vds $(jq -r .version "$FFVDS/plugin.json") from $FFVDS"
else
    echo "no ff-vds at $FFVDS: the VDS has no plugin"
fi
# The LaneTag Hub on a T1 or V400 (the Peripherals card's hub): AFC, its
# IFS unit and the [ifs] module, set up as on a real T1. FLSUN_AFC's
# scripts/afc_setup.sh runs AFC's own installer (a BoxTurtle, no buffer,
# the T1's runout switch as AFC's toolhead sensor) and its T1 defaults
# (scripts/t1_defaults.py); then, as
# lanetag-hub-klipper's install.sh does, the hub's AFC_IFS unit in place
# of the BoxTurtle and its [ifs] on the hub's port. Into
# config/kiln-flsun/afc-hub/, which the peripherals config includes.
AFC=${AFC:-$HOME/Dev/3D-Printing/AFC-Klipper-Add-On}
AFC_REF=${AFC_REF:-v1.3.0}
HUBK=${LANETAG_HUB_KLIPPER:-$HOME/workspace/lanetag-hub-klipper}
FAFC=${FLSUN_AFC:-$HOME/workspace/FLSUN_AFC}
HUB_UNITS=${HUB_UNITS:-2}
if [ -d "$AFC/.git" ] && [ -f "$HUBK/AFC_IFS.py" ] && [ -f "$FAFC/scripts/afc_setup.sh" ]; then
    A=$(mktemp -d)
    mkdir -p "$A/afc" "$A/config" "$A/klipper/klippy/extras"
    git -C "$AFC" archive "$AFC_REF" | tar -x -C "$A/afc"
    printf 'UNIT=BoxTurtle4\nBUFFER=None\nTOOLHEAD_SENSOR=t1\n' > "$A/unit.conf"
    bash "$FAFC/scripts/afc_setup.sh" "$A/afc" "$A/config" "$A/klipper" "$A/unit.conf" >/dev/null
    # and FLSUN_AFC's T1 values (the park position, ...), as its install.sh sets
    python3 "$FAFC/scripts/t1_defaults.py" macro-vars "$A/config/AFC" >/dev/null
    cp "$A"/afc/extras/*.py "$T/klippy/extras/"
    cp "$HUBK/ifs.py" "$HUBK/AFC_IFS.py" "$HUBK/hub_lanes.py" "$FAFC/extras/flsun_afc.py" "$T/klippy/extras/"
    H=$T/config/kiln-flsun/afc-hub
    mkdir -p "$H"
    cp -r "$A/config/AFC" "$H/"
    rm -rf "$H/AFC/AFC_Turtle_1.cfg" "$H/AFC/mcu"
    sed -i "s|^VarFile:[^#]*|VarFile: /config/kiln-flsun/afc-hub/AFC/AFC.var   |" "$H/AFC/AFC.cfg"
    i=1
    while [ $i -le $((HUB_UNITS * 4)) ]; do
        printf '[AFC_lane lane%d]\nunit: IFS:%d\nmap: T%d\n\n' $i $i $((i - 1))
        i=$((i + 1))
    done > "$A/lanes"
    # the unit's head sensor: the T1's runout switch (the template's default
    # is the AD5X's ADC sensor), set by hand on a real T1 too
    sed -e "/^__LANES__\$/r $A/lanes" -e '/^__LANES__$/d' \
        -e '/^\[AFC_IFS /a head_sensor: filament_switch_sensor filament_sensor' \
        "$HUBK/config/AFC_IFS_hub.cfg" > "$H/AFC/AFC_IFS_hub.cfg"
    # loads through the hub stop at the T1 runout switch (as on a real T1);
    # with no cutter, an unload pulls the whole strand past the switch (to
    # the nozzle, tool_stn 72 mm) with the extruder retracting along, as
    # Kiln's AD5X ifs.cfg retracts it
    sed "s|__SERIAL__|/dev/ttyACM0|" "$HUBK/config/lanetag_hub_ifs.cfg" > "$H/lanetag_hub_ifs.cfg"
    python3 - "$H/lanetag_hub_ifs.cfg" <<'PY'
import sys
p = sys.argv[1]
s = open(p).read()
add = ('head_sensor: filament_switch_sensor filament_sensor\n'
       'unload_length: 100\n'
       'unload_gcode:\n'
       '  {% if params.RETRACT|default(1)|int %}\n'
       '  M83\n'
       '  G1 E-{params.LENGTH|default(60)} F{params.SPEED|default(600)}\n'
       '  {% endif %}\n')
assert s.count('[ifs]\n') == 1, 'lanetag_hub_ifs.cfg: its [ifs] changed'
open(p, 'w').write(s.replace('[ifs]\n', '[ifs]\n' + add))
PY
    cp "$FAFC/config/flsun_afc.cfg" "$H/"
    rm -rf "$A"
    echo "AFC $(git -C "$AFC" describe --tags "$AFC_REF") + lanetag-hub-klipper $(cat "$HUBK/COMMIT" 2>/dev/null) + FLSUN_AFC $(cat "$FAFC/COMMIT" 2>/dev/null): $HUB_UNITS IFS behind the hub"
else
    echo "no AFC ($AFC), lanetag-hub-klipper ($HUBK) or FLSUN_AFC ($FAFC): the hub has no Klipper side"
fi
cp "$HERE/kiln_shims.py" "$T/home/pyodide/"
rm -f "$SIM/public/klippy/klippy.zip"
(cd "$T" && zip -qr "$SIM/public/klippy/klippy.zip" .)
# The firmware images the page boots (public/fw/), from Kiln OS's build:
# the main board's .bin as flashed, the N32 boards' .hex as flash images
# (the application at 0x10000, after stock's boot loader)
FW=${KILN_FW:-$(ls -d "$HOME"/workspace/kiln-c5-integration3/firmware/builds/creator5/v* | sort -V | tail -1)}
mkdir -p "$SIM/public/fw"
cp "$FW/mainboard.bin" "$FW/mainboard-stageb.bin" "$SIM/public/fw/"
# an Intel hex as a flash image from 0x08000000
hex2bin() {
    python3 - "$1" "$2" <<'PY'
import sys
data, base = {}, 0
for line in open(sys.argv[1]):
    rec = bytes.fromhex(line.strip()[1:])
    n, addr, kind, body = rec[0], int.from_bytes(rec[1:3], "big"), rec[3], rec[4:4 + rec[0]]
    if kind == 0:
        for i, b in enumerate(body):
            data[base + addr + i] = b
    elif kind == 4:
        base = int.from_bytes(body, "big") << 16
lo, hi = 0x08000000, max(data) + 1
img = bytearray(b"\xff" * (hi - lo))
for a, b in data.items():
    img[a - lo] = b
open(sys.argv[2], "wb").write(img)
PY
}
for b in heaterboard eboard; do
    hex2bin "$FW/$b.hex" "$SIM/public/fw/$b.bin"
done
echo "firmware from $FW"
# The AD5X's: Kiln OS's builds for its main and toolhead boards (the
# newest firmware folder with both), from the tree with its config
AFW=$(for d in $(ls -d "${KILN_FLSUN:-$HOME/workspace/kiln-flsunt1}"/klipper/mcu-firmware/v* 2>/dev/null | sort -V); do
    [ -f "$d/mainboard.bin" ] && [ -f "$d/eboard.hex" ] && echo "$d"; done | tail -1)
if [ -n "$AFW" ]; then
    cp "$AFW/mainboard.bin" "$SIM/public/fw/ad5x-mainboard.bin"
    hex2bin "$AFW/eboard.hex" "$SIM/public/fw/ad5x-eboard.bin"
    echo "AD5X firmware from $AFW"
fi
ls -la "$SIM/public/klippy" "$SIM/public/pyodide" "$SIM/public/fw" | head -30
