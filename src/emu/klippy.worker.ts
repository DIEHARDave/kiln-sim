// Klippy (Pyodide) in lockstep with the emulated board, in a worker: the
// page's rendering doesn't delay klippy's turns. The board itself runs on
// QEMU's threads; this worker reaches its bridge through the shared wasm
// memory the page hands over.
//
// Copyright (C) 2026  Hunter Laux
// This file may be distributed under the terms of the GNU GPLv3 license.

import { KilnBoard } from './kilnboard.js';
import { setupKlippyHost } from './klippyhost.js';
import { C5World } from './world.js';

export type ToWorker =
  | { kind: 'start'; boards: { memory: WebAssembly.Memory; base: number; path: string }[]; config: string; rate: number; origin: string; bridge?: boolean; hostname?: string; printerName?: string }
  | { kind: 'gcode'; line: string }
  | { kind: 'file'; name: string; text: string }
  | { kind: 'pace'; rate: number; paused: boolean };

export type FromWorker =
  | { kind: 'stage'; text: string }
  | { kind: 'log'; text: string }
  | { kind: 'response'; text: string }
  | { kind: 'status'; status: Record<string, Record<string, unknown>> }
  | { kind: 'exit'; result: string }
  | { kind: 'world'; events: number[][]; tool: number; log: string[] };

const post = (m: FromWorker) => (self as unknown as Worker).postMessage(m);
let host: { gcode(l: string): void; run(c: string, hostname?: string): Promise<unknown>; apiIn(b: Uint8Array | null): void } | null = null;
let moonraker: URL | null = null; // a real Moonraker's HTTP API (helix/), when bridged
const pending: string[] = [];
// the printer's time against the wall's: rate x (0: as fast as it goes),
// or held while paused
let rate = 1;
let paused = false;
let base = { wall: 0, emu: 0 };
let board: KilnBoard | null = null; // the main board (its clock for the pace)
// G-code files for klippy's virtual_sdcard (py/config: path /gcodes)
let pyFS: { mkdirTree(p: string): void; writeFile(p: string, d: string): void } | null = null;
const pendingFiles: { name: string; text: string }[] = [];
function writeFile(name: string, text: string) {
  if (moonraker) upload(name, text);
  if (!pyFS) return pendingFiles.push({ name, text });
  pyFS.mkdirTree('/gcodes');
  pyFS.writeFile('/gcodes/' + name, text);
}

async function start(m: Extract<ToWorker, { kind: 'start' }>) {
  const boards = m.boards.map((b) => ({ board: new KilnBoard(b.memory, b.base), path: b.path }));
  board = boards[0].board;
  rate = m.rate;
  post({ kind: 'stage', text: 'Loading Python and klippy…' });
  const pyodideUrl = new URL('/pyodide/', m.origin).href;
  const { loadPyodide } = await import(/* @vite-ignore */ pyodideUrl + 'pyodide.mjs');
  const log = (text: string) => post({ kind: 'log', text });
  const py = await loadPyodide({ indexURL: pyodideUrl, stdout: log, stderr: log });
  await py.loadPackage(['cffi', 'jinja2']);
  pyFS = py.FS;
  py.FS.mkdirTree('/gcodes');
  for (const f of pendingFiles.splice(0)) writeFile(f.name, f.text);
  py.unpackArchive(await (await fetch(new URL('/klippy/klippy.zip', m.origin))).arrayBuffer(), 'zip', { extractDir: '/' });
  const b = board;
  base = { wall: performance.now(), emu: b.parkTime() / 1e9 };
  const pace = async (to: number) => {
    if (paused) {
      while (paused) await new Promise((r) => setTimeout(r, 100));
      base = { wall: performance.now(), emu: b.parkTime() / 1e9 };
    }
    if (!rate) return;
    const wait = base.wall + (to - base.emu) * 1000 / rate - performance.now();
    if (wait > 1) await new Promise((r) => setTimeout(r, Math.min(wait, 1000)));
  };
  // the printer around the boards: the switches the head trips, the tool
  // changer; the toolhead board's events go to the page from here
  const eboard = boards.find((x) => x.path === '/dev/kiln-eboard')?.board;
  const heater = boards.find((x) => x.path === '/dev/kiln-heater')?.board;
  const world = eboard ? new C5World({ main: b, eboard, heater, forward: true }) : undefined;
  if (world) {
    setInterval(() => post({ kind: 'world', events: world.takeEboardEvents(), tool: world.heldTool(),
                             log: world.log.splice(0) }), 50);
  }
  // Moonraker's connection to this klippy, through helix/bridge.py
  const bridge = m.bridge ? openBridge(m.origin, () => nameIt(m.printerName)) : null;
  if (bridge) {
    moonraker = new URL('/moonraker/', m.origin);
    for (const f of pendingFiles) upload(f.name, f.text);
  }
  host = await setupKlippyHost({
    py, boards, files: {}, pace, world,
    ...(bridge ? { onApi: bridge.send, onApiReset: bridge.reset, fetchGcode } : {}),
    onResponse: (text: string) => post({ kind: 'response', text }),
    onStatus: (status: Record<string, Record<string, unknown>>) => post({ kind: 'status', status }),
  });
  for (const l of pending.splice(0)) host.gcode(l);
  post({ kind: 'stage', text: '' });
  host.run(m.config, m.hostname).then(
    (r) => post({ kind: 'exit', result: String(r) }),
    (e) => post({ kind: 'exit', result: `error: ${e}` }));
}

// A real Moonraker's G-code files (helix/): the page's files go to its
// gcodes folder too, so HelixScreen lists them; a print started there
// fetches its file into klippy's /gcodes (kiln_lockstep.py)
function upload(name: string, text: string) {
  const form = new FormData();
  form.append('file', new Blob([text]), name);
  fetch(new URL('server/files/upload', moonraker!), { method: 'POST', body: form })
    .catch((e) => post({ kind: 'log', text: `upload of ${name} to Moonraker: ${e}` }));
}
async function fetchGcode(name: string): Promise<Uint8Array | null> {
  const path = name.split('/').map(encodeURIComponent).join('/');
  const r = await fetch(new URL('server/files/gcodes/' + path, moonraker!));
  return r.ok ? new Uint8Array(await r.arrayBuffer()) : null;
}

// This printer's name where Moonraker's clients keep it (Mainsail's and
// Fluidd's namespaces; HelixScreen reads them too): one Moonraker serves
// every printer of the sim, so each tab names its own when Moonraker connects
function nameIt(name?: string) {
  if (!name || !moonraker) return;
  for (const [namespace, key] of [['mainsail', 'general.printername'], ['fluidd', 'general.instanceName']])
    fetch(new URL('server/database/item', moonraker), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ namespace, key, value: name }),
    }).catch((e) => post({ kind: 'log', text: `naming the printer in Moonraker: ${e}` }));
}

// The bridge to a real Moonraker (helix/bridge.py, on the page's server at
// /kiln-bridge/): Moonraker's bytes in for klippy's API socket, klippy's
// out. Tried again every 5 s while it isn't there.
function openBridge(origin: string, onMoonraker: () => void) {
  let ws: WebSocket | null = null;
  const url = new URL('/kiln-bridge/', origin);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  const connect = () => {
    const w = new WebSocket(url);
    w.binaryType = 'arraybuffer';
    w.onopen = () => { ws = w; post({ kind: 'log', text: 'bridge: connected' }); };
    w.onmessage = (e) => {
      if (typeof e.data === 'string') {
        // a Moonraker connection began or ended: either way, a fresh client
        if (e.data === 'open' || e.data === 'close') host?.apiIn(null);
        if (e.data === 'open') onMoonraker();
      } else host?.apiIn(new Uint8Array(e.data as ArrayBuffer));
    };
    w.onclose = (e) => {
      if (ws === w) { ws = null; host?.apiIn(null); }
      // a newer tab has the bridge now: this one leaves it (else the two
      // would take it from each other every 5 s)
      if (e.reason === 'another tab took over') {
        post({ kind: 'log', text: 'bridge: another tab has HelixScreen now; reload this one to take it back' });
        return;
      }
      setTimeout(connect, 5000);
    };
  };
  connect();
  return {
    send: (b: Uint8Array) => { if (ws?.readyState === WebSocket.OPEN) ws.send(b); },
    reset: () => { if (ws?.readyState === WebSocket.OPEN) ws.send('reset'); },
  };
}

self.onmessage = (e: MessageEvent<ToWorker>) => {
  const m = e.data;
  if (m.kind === 'start') start(m).catch((err) => post({ kind: 'exit', result: `could not start: ${err}` }));
  else if (m.kind === 'gcode') {
    if (host) host.gcode(m.line);
    else pending.push(m.line);
  } else if (m.kind === 'file') {
    writeFile(m.name, m.text);
  } else if (m.kind === 'pace') {
    rate = m.rate;
    paused = m.paused;
    if (board) base = { wall: performance.now(), emu: board.parkTime() / 1e9 };
  }
};
