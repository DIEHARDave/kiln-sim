# HelixScreen in the simulator

The page's touchscreen with `?engine=klipper&screen=helix` is Kiln OS's
HelixScreen, the program the Creator 5 runs, built for WebAssembly. It talks
to the simulated printer's Moonraker (`src/emu/moonshim.ts`), which answers
from Kiln OS's klippy running in the same page.

## Source

HelixScreen is GPLv3. The build comes from these public sources (`SOURCES`):

1. upstream [HelixScreen](https://github.com/prestonbrown/helixscreen) at the
   version Kiln OS pins (`HELIX_VERSION`);
2. Kiln OS's HelixScreen patches for the Creator 5 image
   (`buildroot/patches/shared/helixscreen`, then `creator5/helixscreen`, at
   `KILN_REV`);
3. the browser port in `patches/` (this folder):
   - `wasm/`: the Emscripten build (threads, JSPI, SDL on a canvas), the
     runtime file pack, a test page;
   - `MoonrakerClient`'s WebSocket as a transport the page answers
     (`HELIX_PLATFORM_WASM`); no mDNS, outside HTTPS or Wi-Fi supplicant in
     a browser;
   - libhv's HTTP requests answered by the page (REST, files, thumbnails);
   - a fix to LVGL's SDL mouse wheel on Emscripten.

`build.sh` does all of it from a clean checkout, with emsdk at the version in
`EMSDK_VERSION`.

## Release

The built files are not in git. They're attached to a release of this
repository, named in `RELEASE`; the kilnos.org build downloads that release
into `public/helix/`. To make a new one:

```sh
helix/build.sh                                 # build/helix-src
HELIX=build/helix-src py/stage_helix.sh        # public/helix/
gh release create helixscreen-wasm-<n> public/helix/* \
  -R kilnos-labs/kiln-sim --title "HelixScreen for the simulator <n>" \
  --notes-file helix/README.md
echo helixscreen-wasm-<n> > helix/RELEASE
```

## Running it locally

`py/stage_helix.sh`, then `npm run dev` and open
`/?engine=klipper&screen=helix`. The dev server isolates the page; on
kilnos.org a service worker does (`src/site/coi-sw.js`, `src/coi.ts`). It
needs a browser with JSPI (Chrome 137 or later).
