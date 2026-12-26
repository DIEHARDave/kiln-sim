// SPDX-License-Identifier: GPL-3.0-or-later
// The whole AD5X in Node, no browser: its main board and toolhead board on
// QEMU (wasm), its bed weighing board and its IFS, klippy (Pyodide) in
// lockstep with them on Kiln OS's AD5X config. It runs a list of steps, one
// after another, and exits with 1 at the first one that goes wrong: a check
// to run on a Kiln OS tree before a release.
// usage: node --experimental-wasm-jspi spike/lockstep_ad5x.mjs <qemu-system-arm.js> <fw dir> [wall s]
//   <fw dir>: ad5x-mainboard.bin, ad5x-eboard.bin (flash images, py/stage.sh)
//   [wall s]: give up after this long (default 1800)
//   KILN=<a Kiln OS tree>: its config and extras (py/kiln_ad5x_config.py),
//     not public/klippy/klippy.zip's
//   SPOOLS=1,2,3: the IFS's channels with a spool
//   FILES=<a.gcode>,...: G-code files for the printer
//   VERBOSE=1: klippy's and the boards' logs too
//   STEPS: the steps, a line or a | between them:
//     G28                     G-code; it must go through (an unknown command doesn't)
//     !IFS_LOAD SLOT=4        G-code that must fail
//     ?ifs&toolhead           Klipper objects, printed
//     @spool 1 out            a spool in, or out: it ran out there
//     @fault jam2             (jam1-jam4, home) wrong with the IFS; none: @fault
//     @cable out | @power off the IFS's
//     @wait 5                 printer seconds
//     @until print_stats.state=complete   ... until an object's field is that
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadPyodide } from 'pyodide';
import { KilnBoard, LOCKSTEP } from '../src/emu/kilnboard.js';
import { setupKlippyHost } from '../src/emu/klippyhost.js';
import { addAd5x } from '../src/emu/ad5xworld.js';
import { IFS_FAULTS } from '../src/emu/ad5xifs.js';

const [js, fw, secs = '1800'] = process.argv.slice(2);
if (!js || !fw) { console.error('usage: lockstep_ad5x.mjs <qemu-system-arm.js> <fw dir> [wall s]'); process.exit(2); }
const SIM = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const VERBOSE = !!process.env.VERBOSE;
const STEPS = (process.env.STEPS ?? 'G28|M109 S220|IFS_LOAD SLOT=1|T1|IFS_UNLOAD|M104 S0')
  .split(/[|\n]/).map((s) => s.trim()).filter(Boolean);
const t0 = performance.now();
let main = null;
const say = (...a) => console.log(`[${((performance.now() - t0) / 1000).toFixed(1)} s, printer ${main ? (main.parkTime() / 1e9).toFixed(1) : '0.0'} s]`, ...a);
const end = (code, why) => { say(why); process.exit(code); };
setTimeout(() => end(1, `FAILED: not done after ${secs} s`), +secs * 1000);

const factory = (await import(path.resolve(js))).default;
const wasm = fs.readFileSync(path.resolve(js).replace(/\.js$/, '.wasm'));
const boot = (machine, file) => KilnBoard.boot({
  factory, machine, firmware: fs.readFileSync(path.join(fw, file)), flags: LOCKSTEP,
  instantiate: (imports) => WebAssembly.instantiate(wasm, imports),
  log: (s) => VERBOSE && s && !/NVIC/.test(s) && say(`[${machine}]`, s),
});
main = await boot('kiln-ad5x-mainboard', 'ad5x-mainboard.bin');
const eboard = await boot('kiln-ad5x-eboard', 'ad5x-eboard.bin');

const klog = []; // klippy's last lines, for when it goes wrong
const out = (s) => { if (s.startsWith('Stats')) return; klog.push(s); if (klog.length > 40) klog.shift(); if (VERBOSE) say('[klippy]', s); };
const py = await loadPyodide({ stdout: out, stderr: out });
await py.loadPackage(['cffi', 'jinja2']);
py.unpackArchive(new Uint8Array(fs.readFileSync(path.join(SIM, 'public/klippy/klippy.zip'))), 'zip', { extractDir: '/' });
if (process.env.KILN) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ad5x-config-'));
  try {
    say(execFileSync('python3', [path.join(SIM, 'py/kiln_ad5x_config.py'), process.env.KILN, tmp], { encoding: 'utf8' }).trim());
    if (!fs.existsSync(path.join(tmp, 'ad5x-kiln.cfg'))) end(1, `FAILED: no AD5X in ${process.env.KILN}`);
    // nothing of the zip's tree left among it
    py.runPython("import shutil; shutil.rmtree('/config/kiln-ad5x', ignore_errors=True)");
    for (const f of fs.readdirSync(tmp, { recursive: true, withFileTypes: true })) {
      if (!f.isFile()) continue;
      const dir = path.posix.join('/config', path.relative(tmp, f.parentPath));
      py.FS.mkdirTree(dir);
      py.FS.writeFile(`${dir}/${f.name}`, fs.readFileSync(path.join(f.parentPath, f.name)));
    }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}
for (const dir of ['/gcodes', '/home/klipper/printer_data/gcodes']) {
  py.FS.mkdirTree(dir);
  for (const f of (process.env.FILES ?? '').split(',').filter(Boolean)) py.FS.writeFile(`${dir}/${path.basename(f)}`, fs.readFileSync(f));
}

const spools = (process.env.SPOOLS ?? '1,2,3').split(',').filter(Boolean).reduce((m, c) => m | 1 << (+c - 1), 0);
const { world, ifs } = addAd5x(py.FS, { main, eboard, ifs: { path: '/dev/ad5x-ifs', plugged: true, powered: true, spools } });

let unknown = false; // Klipper only says so, and goes on
// klippy's API: requests and their answers
let id = 0;
const waiting = new Map();
const host = await setupKlippyHost({
  py, files: {}, world,
  boards: [{ board: main, path: '/dev/kiln' }, { board: eboard, path: '/dev/kiln-ad5x-eboard' }],
  onResponse: (s) => {
    unknown ||= /Unknown command/.test(s);
    if (s.trim() && s.trim() !== 'ok' && (VERBOSE || !/^(ok )?B:/.test(s))) say('  ', s); // (B:, T0: a heating wait's)
  },
  onApi: (m) => {
    waiting.get(m.id)?.(m);
    waiting.delete(m.id);
  },
});
const ask = (method, params = {}) => new Promise((resolve) => {
  waiting.set(++id, resolve);
  host.api({ id, method, params });
});
const query = async (names) => (await ask('objects/query', { objects: Object.fromEntries(names.map((n) => [n, null])) })).result?.status;
const printerWait = async (s) => {
  const to = main.parkTime() / 1e9 + s;
  while (main.parkTime() / 1e9 < to) await new Promise((r) => setTimeout(r, 20));
};
const died = (r) => end(1, `FAILED: klippy ended (${r})\n${klog.join('\n')}`);
host.run(process.env.CONFIG ?? '/config/ad5x-kiln.cfg').then(died, died);

for (;;) {
  await printerWait(0.5);
  const s = (await ask('info')).result;
  if (s?.state === 'ready') break;
  if (s && s.state !== 'startup') end(1, `FAILED: klippy: ${s.state}: ${s.state_message}`);
}
say('klippy is ready');

const onOff = { on: true, in: true, off: false, out: false };
async function control(step) {
  const [what, a, b] = step.split(/\s+/);
  if (what === 'spool' && +a >= 1 && +a <= 4 && b in onOff) return ifs.setSpool(+a, onOff[b]);
  if (what === 'fault' && (!a || IFS_FAULTS.includes(a))) return ifs.setFault(a ?? '');
  if (what === 'cable' && a in onOff) return ifs.plug(onOff[a]);
  if (what === 'power' && a in onOff) return ifs.setPower(onOff[a]);
  if (what === 'wait' && +a > 0) return printerWait(+a);
  const m = /^until (.+)\.(\w+)=(.*)$/.exec(step);
  if (!m) return end(1, `FAILED: no such step: @${step}`);
  for (;;) {
    const st = await query([m[1], 'webhooks']);
    if (st && !(m[2] in (st[m[1]] ?? {}))) return end(1, `FAILED: no ${m[1]}.${m[2]}`);
    if (String(st?.[m[1]]?.[m[2]]) === m[3]) return undefined;
    if (st?.webhooks?.state !== 'ready') return end(1, `FAILED: klippy: ${st?.webhooks?.state_message}`);
    await printerWait(0.5);
  }
}
for (const step of STEPS) {
  say(step);
  if (step[0] === '@') { await control(step.slice(1)); continue; }
  if (step[0] === '?') { say('  ', JSON.stringify(await query(step.slice(1).split('&')))); continue; }
  const fails = step[0] === '!';
  unknown = false;
  const r = await ask('gcode/script', { script: fails ? step.slice(1) : step });
  if ((!!r.error || unknown) !== fails) end(1, `FAILED: ${step}: ${r.error?.message ?? (unknown ? 'unknown command' : 'went through')}`);
}
end(0, `done: ${STEPS.length} steps went as they should`);
