// SPDX-License-Identifier: GPL-3.0-or-later
// The Creator 5 Pro in Node on Klipper's own MCU code in WebAssembly (the
// three boards, src/mcu/wasm/) and Kiln OS's klippy and config (Pyodide,
// public/kiln/klippy.zip from py/stage_kiln.sh), in lockstep.
// usage: node --experimental-wasm-jspi spike/wasm_printer.mjs [printer s]
//   GCODE='G28|...' sent once klippy is ready, one line after another
//   (each when the previous one has answered "ok" or "!!"), from 2 s of
//   printer time after Ready
import fs from 'node:fs';
import path from 'node:path';
import { loadPyodide } from 'pyodide';
import { WasmBoard } from '../src/emu/wasmboard.js';
import { setupKlippyHost } from '../src/emu/klippyhost.js';
import { C5World } from '../src/emu/world.js';
import { C5Thermal } from '../src/emu/thermal.js';

const SIM = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const secs = +(process.argv[2] ?? 60);
const t0 = performance.now();
const wall = () => ((performance.now() - t0) / 1000).toFixed(1);
const W = path.join(SIM, 'src/mcu/wasm');
const board = async (name) => WasmBoard.create({
  name,
  factory: (await import(path.join(W, `${name}.mjs`))).default,
  dict: JSON.parse(fs.readFileSync(path.join(W, `${name}.dict`))),
  module: await WebAssembly.compile(fs.readFileSync(path.join(W, `${name}.wasm`))),
  log: (s) => console.log(`[${name}]`, s),
});
const main = await board('main'), eboard = await board('eboard'), heater = await board('heater');
console.log(`[${wall()}] three boards up`);

const py = await loadPyodide({ stdout: (s) => !s.startsWith('Stats') && console.log('[klippy]', s) });
await py.loadPackage(['cffi', 'jinja2']);
py.unpackArchive(new Uint8Array(fs.readFileSync(path.join(SIM, 'public/kiln/klippy.zip'))), 'zip', { extractDir: '/' });
const thermal = new C5Thermal({ heater, main });
const world = new C5World({ main, eboard, heater, thermal, probe: true });
const GCODE = (process.env.GCODE ?? '').split('|').filter(Boolean);
let ready = false, host;
const next = () => {
  const g = GCODE.shift();
  if (g) { console.log(`[${wall()}] ${(main.parkTime() / 1e9).toFixed(2)} s: sending ${g}`); host.gcode(g); }
};
host = await setupKlippyHost({
  py, files: {}, world,
  boards: [{ board: main, path: '/dev/ttyS2' }, { board: eboard, path: '/dev/ttyS5' }, { board: heater, path: '/dev/ttyS4' }],
  onResponse: (s) => {
    console.log(`[${wall()}] [gcode]`, s);
    if (/shutdown/i.test(s) && !globalThis.motorsLogged) { globalThis.motorsLogged = 1; try { logMotors('at shutdown'); } catch (e) { console.log('logMotors', e); } }
    if (!ready && s.includes('Klipper state: Ready')) {
      // as a person would: the switches report about a second after a
      // start (the gcode_buttons), Kiln's macros check them
      ready = true;
      const at = main.parkTime() + 2e9;
      const t = setInterval(() => { if (main.parkTime() >= at) { clearInterval(t); next(); } }, 5);
    }
    else if (ready && (s === 'ok' || s.startsWith('!!'))) next();
  },
});
function logMotors(why) {
  const m = main.M;
  const r = [0, 1, 2].map((ch) => `ch${ch} steps ${m._wasm_motor_position(ch)} rotor ${(m._wasm_motor_angle(ch) * 3200 / (2 * Math.PI)).toFixed(1)}`);
  console.log(`[${wall()}] motors ${why}: ${r.join(' | ')}`);
}
if (process.env.PROFILE) {
  const h = globalThis.kilnHost, adv = h.advance.bind(h);
  let n = 0, dt = 0, busy = 0;
  h.advance = async (w) => { const a = performance.now(), before = main.parkTime(); const r = await adv(w); busy += performance.now() - a; dt += main.parkTime() - before; n++; return r; };
  let last = performance.now();
  setInterval(() => { const now = performance.now(); console.log(`[${wall()}] advance: ${n} calls, ${(dt / 1e6).toFixed(1)} ms printer time, ${busy.toFixed(0)} ms in advance of ${(now - last).toFixed(0)} ms; parks ${[main, eboard, heater].map((b) => (b.parkTime() / 1e9).toFixed(4) + (b.txPending() ? "+tx" : "") + (b.resetting ? "R" : "")).join(" ")}`); n = dt = busy = 0; last = now; }, 2000);
}
setInterval(() => {
  for (const l of world.log.splice(0)) console.log(`[${wall()}] world: ${l}`);
  if (process.env.POS) {
    const p = world.position(), t = thermal.temps();
    console.log(`[${wall()}] ${(main.parkTime() / 1e9).toFixed(2)} s: head ${p.map((v) => v.toFixed(2)).join(', ')}`
      + ` bed ${t.bed.toFixed(1)} T0 ${t.hotends[0].toFixed(1)} switches ${JSON.stringify(world.switches)}`);
  }
}, +(process.env.POS || 1000));
setTimeout(() => { console.log(`[${wall()}] stopping at printer time ${(main.parkTime() / 1e9).toFixed(2)} s`); process.exit(0); }, secs * 1000);
host.run('/home/klipper/printer_data/config/printer.cfg').then((r) => console.log('klippy exited', r), (e) => console.log('klippy failed', e));
