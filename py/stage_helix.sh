#!/bin/bash
# SPDX-License-Identifier: GPL-3.0-or-later
# HelixScreen for the page (src/helix/): the WebAssembly build of Kiln's
# HelixScreen (upstream + Kiln's shared and creator5 patches + the browser
# port, ~/workspace/helix-wasm: wasm/CMakeLists.txt) and its runtime files
# (wasm/pack_assets.py), into public/helix/, served at <base>helix/ and
# fetched only when the page shows the screen. Kiln's Creator 5 settings
# (the image's /usr/share/ad5x/helixscreen-settings.json) go in as they are;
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
cp "$KILN/buildroot/board/creator5/rootfs-overlay/usr/share/ad5x/helixscreen-settings.json" "$OUT/settings.json"
{
  echo "HelixScreen: $(git -C "$HELIX" rev-parse --short HEAD)$(git -C "$HELIX" diff --quiet || echo +local)"
  echo "Kiln settings: $(git -C "$KILN" rev-parse --short HEAD)"
} > "$OUT/BUILD.txt"
du -sh "$OUT"/*
