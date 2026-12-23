# The Christmas game

In Christmas week (December 20 to 26 by the visitor's clock) it snows in the
simulator, and the touchscreen starts with
[Sleigh the Demons](https://github.com/kilnos-labs/kiln-sleigh), djvalic's
snowball fight for the AD5X's screen, built for WebAssembly. `?xmas=1` shows
it any day, `?xmas=0` never. HelixScreen starts when the game ends (EXIT held
for a second, or the button under the screen), so the two never run at once.

| File | What |
|---|---|
| `SOURCE` | the game's commit, and the files served from it with their sha256 |
| `sl_net_page.c` | takes the place of the game's web server, framebuffer and network address: pictures and sounds go to the page, keys and touches come from it. Everything else is the game's own source |
| `include/linux/input.h` | the few names the game's touch code uses |
| `build.sh` | builds `dist/` (committed) with Emscripten |
| `page/` | the frame on the touchscreen: picture, keys, touch, sound (the game's own `audio.js`) |

`../vite.sleigh.ts` serves these at `sleigh/` for the dev server and the
site's build. The data file (6.3 MB), `audio.js` and the licenses are fetched
from the game's repository at `SOURCE`'s commit and checked. The rest of the
Christmas week is in `../src/xmas/`.

To move to a newer version of the game: put its commit and the files' sha256
in `SOURCE`, then run `build.sh`.

## Licenses

This folder and the game are GPL-2.0 (the files here: GPL-2.0-or-later); the
levels, monsters and most sounds are Freedoom's (BSD style). The game runs as a
page of its own in a frame, apart from the simulator (GPL-3.0-or-later).
`gpl-2.0.txt`, `freedoom-copying.txt`, `freedoom-credits.txt`, `CREDITS.md`
and `BUILD.txt` are served next to it.
