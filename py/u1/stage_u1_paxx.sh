#!/bin/bash
# SPDX-License-Identifier: GPL-3.0-or-later
# The Snapmaker U1 on PAXX's Extended Firmware for the page: public/klippy/
# u1-paxx.zip (git-ignored), the OS build "PAXX" (?build=paxx). Snapmaker's
# u1-klipper with PAXX's patches to klippy and the printer's config
# (paxx_apply.py), staged as stage_u1.sh stages stock, with PAXX's
# extended/ config folder beside printer.cfg: extended2.cfg as PAXX ships
# it, extended/klipper/ with its 00_keep.cfg (printer.cfg includes
# extended/klipper/*.cfg).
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
U1_ZIP=u1-paxx.zip EXTRA_CONFIG="$W/lava/extended" "$HERE/stage_u1.sh" "$W"
