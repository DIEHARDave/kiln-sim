/// <reference types="vitest/config" />
import { defineConfig, configDefaults } from 'vitest/config';
import { resolve } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { pyodideDev } from './vite.pyodide';
import { simVersion } from './vite.version';

// The emulator page runs QEMU compiled to wasm on threads over shared
// memory, so the pages must be cross-origin isolated (SharedArrayBuffer).
// "credentialless" keeps the Google Fonts stylesheet loading.
const isolation = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'credentialless',
};

// The real HelixScreen (server/): each panel size's shared screen and the
// bridge that gives Moonraker this page's klippy, on the page's own origin.
// Host passes through: HelixScreen's touch checks need it (an IP, Origin
// matching Host). The screens are framed in this cross-origin-isolated
// page, so they carry its embedder policy too.
// server/'s ports: the page's stack (docker-compose.yml's defaults), or
// another's from its env file (KS_ENV=server/test.env: the tests' own, so
// a test never takes the page's printer)
const stack: Record<string, string> = {};
if (process.env.KS_ENV && existsSync(process.env.KS_ENV))
  for (const line of readFileSync(process.env.KS_ENV, 'utf8').split('\n')) {
    const m = /^\s*(KS_\w+)=(\S*)/.exec(line);
    if (m) stack[m[1]] = m[2];
  }
// Names this server answers to besides localhost and IP addresses (Vite's
// guard against a site that points its own name here); server/origins.py
// has the same rule
const allowedHosts = ['.local', '.lan',
  ...(process.env.KS_HOSTS ?? stack.KS_HOSTS ?? '').split(',').map((h) => h.trim()).filter(Boolean)];
const port = (name: string, dflt: number) => Number(process.env[name] ?? stack[name] ?? dflt);

const helixScreen = (at: string, port: number) => ({
  target: `http://127.0.0.1:${port}`,
  rewrite: (p: string) => p.replace(at.slice(0, -1), ''),
  configure: (proxy: { on(e: 'proxyRes', f: (r: { headers: Record<string, string> }) => void): void }) => {
    proxy.on('proxyRes', (r) => { Object.assign(r.headers, isolation); });
  },
});
const server = {
  // the printer's screen on its host (server/screend.py runs the one the
  // page asks /kiln-screen/ for; server/docker-compose.yml's ports)
  '/helixscreen/': helixScreen('/helixscreen/', port('KS_HELIX', 7130)),
  '/kiln-screen/': { target: `http://127.0.0.1:${port('KS_SCREEN', 7139)}`, rewrite: (p: string) => p.replace(/^\/kiln-screen/, '') },
  '/kiln-bridge/': { target: `ws://127.0.0.1:${port('KS_BRIDGE', 7127)}`, ws: true },
  // Sleigh the Demons (server/sleighd_sim.py): its stand-in root helper,
  // and the game's own screen stream (/kiln-sleigh/game/ws-screen)
  '/kiln-sleigh/game/': { target: `http://127.0.0.1:${port('KS_SLEIGH_GAME', 8495)}`, ws: true, rewrite: (p: string) => p.replace(/^\/kiln-sleigh\/game/, '') },
  '/kiln-sleigh/': { target: `http://127.0.0.1:${port('KS_SLEIGH', 7136)}`, rewrite: (p: string) => p.replace(/^\/kiln-sleigh/, '') },
  '/kiln-camera/': { target: `http://127.0.0.1:${port('KS_CAMERA', 7129)}`, rewrite: (p: string) => p.replace(/^\/kiln-camera/, '') },
  // the printer's host on the containers: limits and load (server/limits.py)
  '/kiln-limits/': { target: `http://127.0.0.1:${port('KS_LIMITS', 7128)}`, rewrite: (p: string) => p.replace(/^\/kiln-limits/, '') },
  // its Moonraker's HTTP API: the G-code files (the worker's uploads, a
  // print's file)
  // the stock host (server/stock/): its web server, for the DeltaKit Remote
  // Screen at /stock-host/screen/
  '/stock-host/': {
    target: `http://127.0.0.1:${port('KS_STOCK_HOST', 7380)}`,
    rewrite: (p: string) => p.replace(/^\/stock-host/, ''),
    configure: (proxy: { on(e: 'proxyRes', f: (r: { headers: Record<string, string> }) => void): void }) => {
      proxy.on('proxyRes', (r) => { Object.assign(r.headers, isolation); });
    },
  },
  // the U1's stock system (server/u1stock/): Snapmaker's screen, through
  // screen.py at /u1-stock-host/screen/
  '/u1-stock-host/': {
    target: `http://127.0.0.1:${port('KS_U1_STOCK_HOST', 7480)}`,
    rewrite: (p: string) => p.replace(/^\/u1-stock-host/, ''),
    configure: (proxy: { on(e: 'proxyRes', f: (r: { headers: Record<string, string> }) => void): void }) => {
      proxy.on('proxyRes', (r) => { Object.assign(r.headers, isolation); });
    },
  },
  // its own Moonraker (the stock firmware's): the page follows it with the
  // maker's firmware picked (src/emu/stockprinter.ts)
  '/stock-moonraker/': { target: `http://127.0.0.1:${port('KS_STOCK_MOONRAKER', 7325)}`, ws: true, rewrite: (p: string) => p.replace(/^\/stock-moonraker/, '') },
  // its removable media (server/stock/media.py): the Peripherals card's USB stick
  '/stock-media/': { target: `http://127.0.0.1:${port('KS_STOCK_MEDIA', 7381)}`, rewrite: (p: string) => p.replace(/^\/stock-media/, '') },
  // the U1's controls on the server's boards (server/native/: kiln_native.py
  // --control-port): the Peripherals card and the power button, ?boards=server
  '/u1-native/': { target: `http://127.0.0.1:${port('KS_U1_NATIVE', 7183)}`, rewrite: (p: string) => p.replace(/^\/u1-native/, '') },
  // the Sovol M1D (server/native/m1drun.sh): its touchscreen (m1dpanel.py),
  // its world's controls and its own Moonraker
  '/m1d-screen/': {
    target: `http://127.0.0.1:${port('KS_M1D_SCREEN', 7188)}`,
    rewrite: (p: string) => p.replace(/^\/m1d-screen/, ''),
    configure: (proxy: { on(e: 'proxyRes', f: (r: { headers: Record<string, string> }) => void): void }) => {
      proxy.on('proxyRes', (r) => { Object.assign(r.headers, isolation); });
    },
  },
  '/m1d-native/': { target: `http://127.0.0.1:${port('KS_M1D_NATIVE', 7184)}`, rewrite: (p: string) => p.replace(/^\/m1d-native/, '') },
  // the printer's system in its VM: what is plugged in (m1dsystem.py)
  '/m1d-system/': { target: `http://127.0.0.1:${port('KS_M1D_SYSTEM', 7189)}`, rewrite: (p: string) => p.replace(/^\/m1d-system/, '') },
  '/m1d-moonraker/': { target: `http://127.0.0.1:${port('KS_M1D_MOONRAKER', 7125)}`, ws: true, rewrite: (p: string) => p.replace(/^\/m1d-moonraker/, '') },
  // the stack's Moonraker (server/); its websocket for a page that follows
  // it (?boards=server: the boards and klippy on the server, server/native/)
  '/moonraker/': { target: `http://127.0.0.1:${port('KS_MOONRAKER', 7125)}`, ws: true, rewrite: (p: string) => p.replace(/^\/moonraker/, '') },
};

export default defineConfig({
  define: simVersion(),
  // Pyodide for the Klipper engine without a staged public/pyodide/
  plugins: [pyodideDev()],
  server: { headers: isolation, proxy: server, allowedHosts },
  preview: { headers: isolation, allowedHosts },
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
