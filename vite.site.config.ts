import { defineConfig } from 'vite';
import { resolve } from 'node:path';
import { pyodideAssets } from './vite.pyodide';

// The simulator as kilnos.org serves it, at /sim/: the simulated printer,
// and with ?engine=klipper Kiln OS's klippy on Klipper's own MCU code
// (src/emu/klipper.worker.ts: no SharedArrayBuffer, so no cross-origin
// isolation, which GitHub Pages can't set). Not the QEMU emulator (no
// firmware images or QEMU from public/). Pyodide is copied in at
// /sim/pyodide/ (vite.pyodide.ts), fetched only by ?engine=klipper.
// `npm run build:site` makes dist-site/.
export default defineConfig({
  base: '/sim/',
  publicDir: false,
  // the QEMU emulator's session is swapped for a stub (src/site/no-emu.ts)
  resolve: {
    alias: [{ find: /^\.\/emu\/session$/, replacement: resolve(__dirname, 'src/site/no-emu.ts') }],
  },
  plugins: [pyodideAssets()],
  worker: { format: 'es' },
  define: { 'import.meta.env.VITE_SITE': JSON.stringify('1') },
  build: {
    outDir: 'dist-site',
    emptyOutDir: true,
    rollupOptions: { input: { main: resolve(__dirname, 'index.html') } },
  },
});
