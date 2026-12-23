/// <reference types="vitest/config" />
import { defineConfig, configDefaults } from 'vitest/config';
import { resolve } from 'node:path';
import { pyodideDev } from './vite.pyodide';
import { sleigh } from './vite.sleigh';

// The emulator page runs QEMU compiled to wasm on threads over shared
// memory, so the pages must be cross-origin isolated (SharedArrayBuffer).
// "credentialless" keeps the Google Fonts stylesheet loading.
const isolation = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'credentialless',
};

export default defineConfig({
  // Pyodide for the Klipper engine without a staged public/pyodide/
  plugins: [pyodideDev(), sleigh()],
  server: { headers: isolation },
  preview: { headers: isolation },
  // the workers import modules (the boards, Pyodide) at run time
  worker: { format: 'es' },
  // build/ holds other projects' checkouts (helix/build.sh: HelixScreen's,
  // with tests of its own)
  test: { exclude: [...configDefaults.exclude, 'build/**'] },
  build: {
    rollupOptions: {
      input: {
        main: resolve(__dirname, 'index.html'),
        emu: resolve(__dirname, 'emu.html'),
      },
    },
  },
});
