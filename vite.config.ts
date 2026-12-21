import { defineConfig } from 'vite';
import { resolve } from 'node:path';

// The emulator page runs QEMU compiled to wasm on threads over shared
// memory, so the pages must be cross-origin isolated (SharedArrayBuffer).
// "credentialless" keeps the Google Fonts stylesheet loading.
const isolation = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'credentialless',
};

// The real HelixScreen (helix/): its shared screen and the bridge that
// gives Moonraker this page's klippy, on the page's own origin. Host passes
// through: HelixScreen's touch checks need it (an IP, Origin matching Host).
const helix = {
  '/helixscreen/': {
    target: 'http://127.0.0.1:7130',
    rewrite: (p: string) => p.replace(/^\/helixscreen/, ''),
  },
  '/kiln-bridge/': { target: 'ws://127.0.0.1:7127', ws: true },
};

export default defineConfig({
  server: { headers: isolation, proxy: helix },
  preview: { headers: isolation },
  build: {
    rollupOptions: {
      input: {
        main: resolve(__dirname, 'index.html'),
        emu: resolve(__dirname, 'emu.html'),
      },
    },
  },
});
