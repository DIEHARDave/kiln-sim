#!/bin/bash
# SPDX-License-Identifier: GPL-3.0-or-later
# The Snapmaker U1 on PAXX's Extended Firmware for the page: public/klippy/
# u1-paxx.zip (git-ignored), the OS build "PAXX" (?build=paxx). Snapmaker's
# u1-klipper with PAXX's patches to klippy and the printer's config
# (paxx_apply.py), staged as stage_u1.sh stages stock, with PAXX's
# extended/ config folder beside printer.cfg: extended2.cfg as PAXX ships
# it, extended/klipper/ with its 00_keep.cfg (printer.cfg includes
# extended/klipper/*.cfg).
# And LaneTag for Klipper (lanetag-klipper, LANETAG=<checkout>, default
# ~/workspace/lanetag-klipper) where its snapmaker_u1/install.sh puts it
# (/oem/printer_data/lanetag-klipper), with this simulator's entry point
# in klippy's extras (py/kiln_lanetag.py, its snapmaker_u1 platform). It
# runs when the page's Peripherals card picks it for Filament Detection:
# the card's kiln-sim-peripherals.cfg beside printer.cfg (included from
# extended/klipper/zz_kiln_sim.cfg) then holds [lanetag_klipper] and the
# stock reader off, as PAXX's Firmware Config and the installer leave them.
#
# usage: py/u1/stage_u1_paxx.sh <PAXX checkout> [<u1-klipper checkout>]
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
PAXX=$(cd "$1" && pwd)
U1=$(cd "${2:-$HOME/workspace/u1-klipper-2.1.0}" && pwd)
W=$(mktemp -d)
trap 'rm -rf "$W"' EXIT
# klippy and its config: all the staging reads
cp -a "$U1/klippy" "$U1/lava" "$W/"
python3 "$HERE/paxx_apply.py" "$PAXX" "$W"
CFG=$PAXX/overlays/firmware-extended/02-firmware-config/root/usr/local/share/firmware-config/extended
mkdir -p "$W/lava/extended/klipper"
cp "$CFG/extended2.cfg" "$W/lava/extended/"
cp "$CFG/klipper/00_keep.cfg" "$W/lava/extended/klipper/"
# the page's Peripherals card's config, where it writes one
printf '%s\n' '# Kiln simulator: the Peripherals card'"'"'s config (py/u1/stage_u1_paxx.sh)' \
    '[include ../../kiln-sim-peripherals*.cfg]' > "$W/lava/extended/klipper/zz_kiln_sim.cfg"
R=$W/root
LANETAG=${LANETAG:-$HOME/workspace/lanetag-klipper}
if [ -d "$LANETAG/python/lanetag" ]; then
    P=$R/oem/printer_data/lanetag-klipper
    mkdir -p "$P" "$R/klippy/extras" "$R/home/pyodide"
    (cd "$LANETAG" && find python snapmaker_u1 -name __pycache__ -prune -o -type f -print | cpio -pdm --quiet "$P")
    cp "$HERE/../kiln_lanetag.py" "$R/home/pyodide/"
    # the entry point: this simulator's, in the plugin's folder (klippy's
    # extras/ link to it comes at the first load, as install.sh's would be)
    printf '%s\n' '# LaneTag for Klipper in the simulator: py/kiln_lanetag.py' \
        'def load_config(config):' '    import kiln_lanetag' \
        "    return kiln_lanetag.load_config(config, 'snapmaker_u1', '/oem/printer_data/lanetag-klipper', 'snapmaker_u1')" \
        > "$P/snapmaker_u1/lanetag_klipper.py"
    cp "$P/snapmaker_u1/lanetag_klipper.py" "$R/klippy/extras/lanetag_klipper.py"
    echo "lanetag-klipper $(sed -n 's/^__version__ = "\(.*\)"/\1/p' "$LANETAG/python/lanetag/__init__.py")"
else
    echo "no lanetag-klipper at $LANETAG: staged without it" >&2
fi
U1_ZIP=u1-paxx.zip EXTRA_CONFIG="$W/lava/extended" EXTRA_ROOT="$R" "$HERE/stage_u1.sh" "$W"
