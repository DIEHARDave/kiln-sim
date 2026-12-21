// SPDX-License-Identifier: GPL-3.0-or-later
// The Creator 5 Pro on Klipper's MCU code and Kiln OS's klippy (c5printer.mjs):
// homing, travel at the config's limits on the simulated motors, a tool
// pick-up, Kiln's no-homing-with-a-tool guard and a hotend warm-up.
//   npm run test:mcu   (VERBOSE=1: klippy's output too)
// Exits 1 on the first failed check. Takes a few minutes.
//
// Copyright (C) 2026  Hunter Laux

import { startPrinter } from './c5printer.mjs';

const t0 = performance.now();
const wall = () => ((performance.now() - t0) / 1000).toFixed(1).padStart(6);
let p;
let failed = 0;
const check = (ok, what) => {
  console.log(`${wall()} ${ok ? 'ok  ' : 'FAIL'} ${what}`);
  if (!ok) failed++;
};
const near = (a, b, tol) => Math.abs(a - b) <= tol;
const gcode = async (line) => {
  const r = await p.gcode(line);
  if (process.env.VERBOSE) console.log(`${wall()} > ${line}\n${r.map((s) => `         ${s}`).join('\n')}`);
  return r;
};
const last = (r) => r[r.length - 1];
const ok = (r) => last(r).startsWith('ok');
const head = () => p.world.position();

let shutdown = '';
let readies = 0;
const apiMsgs = [];
let moonHook = () => {};
const responses = [];
// --foc: the main board's real motor control (SimpleFOC, stage C) on the
// fast motor plant; --model: on Kiln's own motor model. Else the demo board
const useModel = process.argv.includes('--model');
const motors = useModel || process.argv.includes('--foc') ? 'foc' : 'demo';
console.log(`motors: ${motors === 'demo' ? "demo (Kiln's glue, ideal motors)" : useModel ? "SimpleFOC on Kiln's model" : 'SimpleFOC on the fast plant'}`);
p = await startPrinter({
  motors,
  model: useModel,
  onApi: (m) => { apiMsgs.push(m); moonHook(m); },
  log: process.env.VERBOSE ? (s) => console.log(s) : () => {},
  onResponse: (s) => {
    if (/MCU '.*' shutdown/.test(s) && !shutdown) shutdown = s;
    if (s.includes('Klipper state: Ready')) readies++;
    responses.push(s);
  },
});
check(true, `klippy ready on the three boards (printer time ${p.now().toFixed(1)} s)`);

// Klipper's API server, as Moonraker uses it (the page's HelixScreen goes
// through it): info, the objects, a subscription's updates
{
  const reply = async (id, timeout = 5) => {
    const t = p.now();
    while (p.now() - t < timeout) {
      const m = apiMsgs.find((x) => x.id === id);
      if (m) return m;
      await p.wait(0.05);
    }
    return null;
  };
  p.host.api({ id: 1, method: 'info', params: {} });
  const info = await reply(1);
  p.host.api({ id: 2, method: 'objects/list', params: {} });
  const list = await reply(2);
  p.host.api({ id: 3, method: 'objects/subscribe', params: { objects: { extruder: ['temperature'], toolhead: null }, response_template: { method: 'status' } } });
  const sub = await reply(3);
  const before = apiMsgs.filter((m) => m.method === 'status').length;
  await p.wait(1);
  const updates = apiMsgs.filter((m) => m.method === 'status').length - before;
  check(info?.result?.state === 'ready' && list?.result?.objects?.includes('creator5_motor stepper_x')
        && typeof sub?.result?.status?.extruder?.temperature === 'number' && updates > 0,
    `API: info ${info?.result?.state}, ${list?.result?.objects?.length} objects, subscription ${updates} updates in 1 s`);
}

// Moonraker for the page's HelixScreen (src/emu/moonshim.ts) on the same
// API: its own methods, klippy's through it, the status pushes HelixScreen
// subscribes to, G-code output, Moonraker's error for an unknown method
{
  const { MoonShim } = await import('../../src/emu/moonshim.ts');
  const waiting = new Map();
  let nextId = 5000;
  const out = [];
  const shim = new MoonShim({
    api: (method, params) => new Promise((resolve, reject) => {
      const id = nextId++;
      waiting.set(id, { resolve, reject });
      p.host.api({ id, method, params });
    }),
    fs: p.py.FS,
    send: (text) => out.push(JSON.parse(text)),
  }, 'moontest');
  moonHook = (m) => {
    const w = waiting.get(m.id);
    if (w) { waiting.delete(m.id); m.error ? w.reject(new Error(m.error.message)) : w.resolve(m.result); }
    else if (m.id === undefined) shim.klippyPush(m);
  };
  let rpcId = 1;
  const rpc = async (method, params = {}) => {
    const id = rpcId++;
    const done = shim.handle(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    const t = p.now();
    while (p.now() - t < 5 && !out.some((m) => m.id === id)) await p.wait(0.05);
    await done;
    return out.find((m) => m.id === id);
  };
  shim.klippyState('ready');
  await p.wait(0.5); // its subscriptions for G-code output and temperatures
  const ident = await rpc('server.connection.identify', { client_name: 'test', version: '1', type: 'display', url: '' });
  const pinfo = await rpc('printer.info');
  const subd = await rpc('printer.objects.subscribe', { objects: { toolhead: ['homed_axes', 'estimated_print_time'], webhooks: null } });
  const files = await rpc('server.files.list', { root: 'gcodes' });
  const unknown = await rpc('server.no.such.method');
  const pushes = out.filter((m) => m.method === 'notify_status_update').length;
  await rpc('printer.gcode.script', { script: 'M118 moonshim says hi' });
  await p.wait(0.5);
  const echoed = out.some((m) => m.method === 'notify_gcode_response' && String(m.params?.[0]).includes('moonshim says hi'));
  await p.wait(1);
  const pushed = out.filter((m) => m.method === 'notify_status_update').length - pushes;
  shim.close();
  moonHook = () => {};
  check(ident?.result?.connection_id > 0 && pinfo?.result?.state === 'ready'
        && subd?.result?.status?.webhooks?.state === 'ready' && Array.isArray(files?.result)
        && unknown?.error?.code === -32601 && echoed && pushed > 0,
    `Moonraker stand-in: info ${pinfo?.result?.state}, subscribed webhooks ${subd?.result?.status?.webhooks?.state}, `
    + `${files?.result?.length} files, G-code echo ${echoed}, ${pushed} status pushes in 1 s, unknown method ${unknown?.error?.code}`);
}

// The lockstep reactor's pause to exactly now waits 1 us (kiln_lockstep.py):
// Klipper's probing moves pause to now + a wait under the clock's resolution,
// which once stopped a bed mesh at 1376.348996 s for good
const paused = p.py.runPython(`
import reactor, kiln_lockstep
seen = []
orig = reactor.PollReactor.pause
reactor.PollReactor.pause = lambda self, w: seen.append(w)
class _At:
    def monotonic(self): return 1376.348996
try:
    for w in (1376.348996, 1376.348996 + 1e-14, 0., 1377.):
        kiln_lockstep.LockstepReactor.pause(_At(), w)
finally:
    reactor.PollReactor.pause = orig
seen`).toJs();
check(paused[0] > 1376.348996 && paused[1] > 1376.348996 && paused[2] === 0 && paused[3] === 1377,
  `a pause to exactly now moves on: ${paused.map((w) => w.toFixed(7)).join(', ')}`);

let r = await gcode('G28');
await gcode('M400');
let h = head();
check(ok(r) && near(h[0], 130, 0.1) && near(h[1], 130, 0.1) && near(h[2], 10, 0.1),
  `G28: X, Y on their switches, Z on the probe pin at the bed's center (${h.map((v) => v.toFixed(2)).join(', ')})`);

// at the config's limits: 600 mm/s, 30,000 mm/s^2 per motor (limited_corexy)
for (const [x, y] of [[10, 200], [250, 20], [10, 20], [130, 130]]) {
  r = await gcode(`G1 X${x} Y${y} F36000`);
  await gcode('M400');
  h = head();
  check(ok(r) && !shutdown && near(h[0], x, 0.1) && near(h[1], y, 0.1),
    `travel to ${x}, ${y} at 600 mm/s${shutdown ? `: ${shutdown}` : ''}`);
  if (shutdown) process.exit(1);
}

// The X motor's status from its board: energized near its run current
// (1.8 A; the trip is 2.5 A), no stall or fallback; stage C closed its loop on the real
// control path (foc), and never on the demo's ideal motors
r = await gcode('MOTOR_STATUS STEPPER=stepper_x');
{
  const st = r.join(' ');
  const peak = +(/peak ([\d.]+) A/.exec(st)?.[1] ?? 0);
  const handovers = +(/handovers (\d+)/.exec(st)?.[1] ?? -1);
  check(ok(r) && /energized/.test(st) && peak >= 1.5 && peak <= 2.0 && /fallbacks 0, stalls 0/.test(st)
        && (motors === 'foc' ? handovers > 0 : handovers === 0),
    `MOTOR_STATUS X: energized, peak ${peak} A, ${handovers} stage C handovers, no fallback or stall`);
}

r = await gcode('T0');
await gcode('M400');
const sw = p.world.switches;
r = await gcode('M114');
check(sw.grip0 && !sw.dock0 && r.some((s) => s.includes('Z:7.000')),
  `T0 picked up (gripped, out of its dock; Z 7.000 with its 3 mm drop): ${r[0]}`);

r = await gcode('G28 Z');
check(last(r).startsWith('!!') && last(r).includes('T0 is on the carriage'), `G28 Z refused with T0 on: ${last(r).slice(0, 90)}`);
r = await gcode('G28');
check(last(r).startsWith('!!') && last(r).includes('T0 is on the carriage'), 'G28 refused with T0 on');

await gcode('M104 S200');
const start = p.now();
let temp = 0;
while (p.now() - start < 120) {
  await p.wait(5);
  r = await gcode('M105');
  temp = +(/T0:([\d.]+)/.exec(last(r))?.[1] ?? 0);
  if (p.now() - start > 40 && near(temp, 200, 1)) break;
}
const model = p.thermal.temps().hotends[0];
check(near(temp, 200, 1) && near(model, 200, 2),
  `T0 to 200 C in ${(p.now() - start).toFixed(0)} s: klippy reads ${temp}, the model ${model.toFixed(1)}`);
await gcode('M104 S0');

// An emergency stop (each board's shutdown: a longjmp out of its timer
// code), then FIRMWARE_RESTART (each board's reset): klippy ready again,
// and the boards read the held tool again
const before = readies;
responses.length = 0;
p.host.gcode('M112');
const t = performance.now();
const isDown = (s) => s.includes('Klipper state: Shutdown');
while (performance.now() - t < 20000 && !responses.some(isDown)) await new Promise((r) => setTimeout(r, 50));
check(responses.some(isDown), `M112: ${responses.some(isDown) ? 'shut down' : responses.slice(-3).join(' / ')}`);
p.host.gcode('FIRMWARE_RESTART');
while (performance.now() - t < 120000 && readies === before) await new Promise((r) => setTimeout(r, 50));
check(readies > before, 'FIRMWARE_RESTART: klippy ready again');
// (the tool switches report about a second after a restart)
await p.wait(2);
r = await gcode('G28');
check(last(r).startsWith('!!') && last(r).includes('T0 is on the carriage'),
  `after the restart, the boards read T0 on the carriage again: ${last(r).slice(0, 90)}`);

console.log(`${wall()} ${failed ? `${failed} FAILED` : 'all passed'} (printer time ${p.now().toFixed(0)} s)`);
process.exit(failed ? 1 : 0);
