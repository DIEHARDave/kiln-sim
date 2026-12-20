import { defineConfig } from 'vite';
import { resolve } from 'node:path';

// The simulator as kilnos.org serves it, at /sim/: the simulated printer
// only (no emulated firmware: no QEMU, firmware images, Pyodide or klippy
// in public/, and no cross-origin isolation, which GitHub Pages can't
// set). `npm run build:site` makes dist-site/.
export default defineConfig({
  base: '/sim/',
  publicDir: false,
  // the emulator's modules are swapped for stubs (src/site/no-emu.ts)
  resolve: {
    alias: [{ find: /^\.\/emu\/(emuprinter|session)$/, replacement: resolve(__dirname, 'src/site/no-emu.ts') }],
  },
  define: { 'import.meta.env.VITE_SITE': JSON.stringify('1') },
  build: {
    outDir: 'dist-site',
    emptyOutDir: true,
    rollupOptions: { input: { main: resolve(__dirname, 'index.html') } },
  },
});
