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
p = await startPrinter({
  log: process.env.VERBOSE ? (s) => console.log(s) : () => {},
  onResponse: (s) => { if (/MCU '.*' shutdown/.test(s) && !shutdown) shutdown = s; },
});
check(true, `klippy ready on the three boards (printer time ${p.now().toFixed(1)} s)`);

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

console.log(`${wall()} ${failed ? `${failed} FAILED` : 'all passed'} (printer time ${p.now().toFixed(0)} s)`);
process.exit(failed ? 1 : 0);
