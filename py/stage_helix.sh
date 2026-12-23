#!/bin/bash
# SPDX-License-Identifier: GPL-3.0-or-later
# HelixScreen for the page (src/helix/): the WebAssembly build of Kiln's
# HelixScreen (upstream + Kiln's shared and creator5 patches + the browser
# port, ~/workspace/helix-wasm: wasm/CMakeLists.txt) and its runtime files
# (wasm/pack_assets.py), into public/helix/, served at <base>helix/ and
# fetched only when the page shows the screen. Kiln's Creator 5 settings
# (the image's /usr/share/ad5x/helixscreen-settings.json) go in as they are,
# and the AD5X image's as settings-ad5x.json;
# src/helix/helixscreen.ts adjusts them for the page at load time.
#
# usage: [HELIX=<helix-wasm tree>] [KILN=<Kiln OS checkout>] py/stage_helix.sh
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
SIM=$(cd "$HERE/.." && pwd)
HELIX=${HELIX:-$HOME/workspace/helix-wasm/src}
KILN=${KILN:-$HOME/workspace/kiln-c5-dl}
OUT=$SIM/public/helix
B=$HELIX/build/wasm
mkdir -p "$OUT"
cp "$B/helix-screen.mjs" "$B/helix-screen.wasm" "$OUT/"
python3 "$HELIX/wasm/pack_assets.py" "$HELIX" "$OUT"
# Kiln's settings at the revision helix/SOURCES names (public)
. "$SIM/helix/SOURCES"
git -C "$KILN" show "$KILN_REV:buildroot/board/creator5/rootfs-overlay/usr/share/ad5x/helixscreen-settings.json" > "$OUT/settings.json"
# the other printers' images' settings (src/helix/helixscreen.ts picks by
# printer), from Kiln OS main: $KILN must have $KILN_BOARDS_REV too
for b in $KILN_BOARDS; do
  git -C "$KILN" show "$KILN_BOARDS_REV:buildroot/board/$b/rootfs-overlay/usr/share/ad5x/helixscreen-settings.json" > "$OUT/settings-$b.json"
done
{
  if [ -f "$HELIX/.kiln-sim-patched" ]; then
    # helix/build.sh's tree: the public sources
    echo "HelixScreen $HELIX_VERSION ($HELIX_REPO)"
    echo "+ Kiln OS helixscreen patches (shared, creator5) at $KILN_REV ($KILN_REPO)"
    echo "+ kiln-sim helix/patches at $(git -C "$SIM" rev-parse --short HEAD)$(git -C "$SIM" diff --quiet -- helix || echo +local)"
  else
    echo "HelixScreen: local tree $HELIX at $(git -C "$HELIX" rev-parse --short HEAD)$(git -C "$HELIX" diff --quiet || echo +local)"
  fi
  echo "Kiln settings: $KILN_REV (creator5), $KILN_BOARDS_REV ($KILN_BOARDS)"
  echo "emsdk: $(cat "$SIM/helix/EMSDK_VERSION")"
} > "$OUT/BUILD.txt"
du -sh "$OUT"/*
