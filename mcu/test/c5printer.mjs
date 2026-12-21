// SPDX-License-Identifier: GPL-3.0-or-later
// The Creator 5 Pro in Node: Klipper's own MCU code in WebAssembly (the
// three boards, src/mcu/wasm/ from mcu/build.sh) under Kiln OS's klippy
// and config (Pyodide, src/kiln/klippy.zip from py/stage_kiln.sh), in
// lockstep, with the world (motion, switches, probe) and the heaters.
// Node only (it reads the files from disk); needs --experimental-wasm-jspi.
//
// Copyright (C) 2026  Hunter Laux

import fs from 'node:fs';
import path from 'node:path';
import { loadPyodide } from 'pyodide';
import { WasmBoard } from '../../src/emu/wasmboard.js';
import { setupKlippyHost } from '../../src/emu/klippyhost.js';
import { C5World } from '../../src/emu/world.js';
import { C5Thermal } from '../../src/emu/thermal.js';

const SIM = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const W = path.join(SIM, 'src/mcu/wasm');

/**
 * Boot the printer; resolves once klippy is Ready and the switches have
 * reported (about a second after a start: Kiln's macros check them).
 * @param {object} [o]
 * @param {(s: string) => void} [o.log]  klippy's and the boards' output
 * @param {(s: string) => void} [o.onResponse]  every G-code response line
 * @param {'demo'|'foc'} [o.motors]  the main board: Kiln's glue on ideal motors (demo, the default)
 *   or SimpleFOC and stage C on a motor plant (foc)
 * @param {boolean} [o.model]  foc on Kiln's own motor model (slow) instead of the fast plant
 * @param {(msg: object) => void} [o.onApi]  Klipper's API server's messages (printer.host.api sends)
 */
export async function startPrinter({ log = () => {}, onResponse = () => {}, motors = 'demo', model = false, onApi } = {}) {
  if (model) motors = 'foc';
  const board = async (name, file = name) => WasmBoard.create({
    name,
    factory: (await import(path.join(W, `${file}.mjs`))).default,
    dict: JSON.parse(fs.readFileSync(path.join(W, `${name}.dict`))),
    module: await WebAssembly.compile(fs.readFileSync(path.join(W, `${file}.wasm`))),
    log: (s) => log(`[${name}] ${s}`),
  });
  const main = await board('main', motors === 'foc' ? 'main-foc' : 'main'), eboard = await board('eboard'), heater = await board('heater');
  main.setPlantModel(model);
  const py = await loadPyodide({ stdout: (s) => !s.startsWith('Stats') && log(`[klippy] ${s}`) });
  await py.loadPackage(['cffi', 'jinja2']);
  py.unpackArchive(new Uint8Array(fs.readFileSync(path.join(SIM, 'src/kiln/klippy.zip'))), 'zip', { extractDir: '/' });
  const thermal = new C5Thermal({ heater, main });
  const world = new C5World({ main, eboard, heater, thermal, probe: true, path: true });

  let ready, pending = null;
  const isReady = new Promise((r) => { ready = r; });
  const host = await setupKlippyHost({
    py, files: {}, world, onApi,
    boards: [{ board: main, path: '/dev/ttyS2' }, { board: eboard, path: '/dev/ttyS5' }, { board: heater, path: '/dev/ttyS4' }],
    onResponse: (s) => {
      onResponse(s);
      if (s.includes('Klipper state: Ready')) ready();
      if (!pending) return;
      pending.lines.push(s);
      if (s === 'ok' || s.startsWith('ok ') || s.startsWith('!!')) { const p = pending; pending = null; p.done(p.lines); }
    },
  });
  const now = () => main.parkTime() / 1e9;
  const until = (t) => new Promise((r) => { const i = setInterval(() => { if (now() >= t) { clearInterval(i); r(); } }, 5); });
  const printer = {
    host, world, thermal, boards: { main, eboard, heater }, py,
    /** printer time, s */
    now,
    /** wait for `s` seconds of printer time */
    wait: (s) => until(now() + s),
    /** send one line; resolves with its responses, the last "ok" ("ok ..." for M105) or "!! ..." */
    gcode: (line) => new Promise((done) => { pending = { lines: [], done }; host.gcode(line); }),
    run: host.run('/home/klipper/printer_data/config/printer.cfg'),
  };
  await isReady;
  await printer.wait(2);
  return printer;
}
