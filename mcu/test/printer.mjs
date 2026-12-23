// SPDX-License-Identifier: GPL-3.0-or-later
// The Creator 5 Pro on Klipper's MCU code and Kiln OS's klippy (c5printer.mjs):
// homing, travel at the config's limits on the simulated motors, a tool
// pick-up, Kiln's no-homing-with-a-tool guard and a hotend warm-up.
//   npm run test:mcu   (VERBOSE=1: klippy's output too)
// Exits 1 on the first failed check. Takes a few minutes.
//
// Copyright (C) 2026  Hunter Laux

import { startPrinter } from './c5printer.mjs';
import { bedSurface } from '../../src/emu/world.js';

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

// Moonraker for the page's HelixScreen (src/emu/moonshim.ts, its shared
// state in moonstore.ts) on the same API: its own methods, klippy's through
// it, the status pushes HelixScreen subscribes to, G-code output, Moonraker's
// error for an unknown method; then history, the job queue, power devices,
// file copy and metadata, Kiln's web interface switch, webcams, updates and
// a Moonraker restart
{
  const { MoonShim } = await import('../../src/emu/moonshim.ts');
  const { MoonStore } = await import('../../src/emu/moonstore.ts');
  const waiting = new Map();
  let nextId = 5000;
  const out = [];
  const events = [];
  const store = new MoonStore({
    api: (method, params) => new Promise((resolve, reject) => {
      const id = nextId++;
      waiting.set(id, { resolve, reject });
      p.host.api({ id, method, params });
    }),
    fs: p.py.FS,
    hostEvent: (kind) => events.push(kind),
  });
  const shim = new MoonShim(store, (text) => out.push(JSON.parse(text)), 'moontest');
  moonHook = (m) => {
    const w = waiting.get(m.id);
    if (w) { waiting.delete(m.id); m.error ? w.reject(new Error(m.error.message)) : w.resolve(m.result); }
    else if (m.id === undefined && !store.klippyPush(m)) shim.klippyPush(m);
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
  const notified = (method, since = 0) => out.slice(since).filter((m) => m.method === method);
  store.klippyState('ready');
  await p.wait(0.5); // the store's subscriptions: G-code output, print_stats, the heaters
  const ident = await rpc('server.connection.identify', { client_name: 'test', version: '1', type: 'display', url: '' });
  const pinfo = await rpc('printer.info');
  const subd = await rpc('printer.objects.subscribe', { objects: { toolhead: ['homed_axes', 'estimated_print_time'], webhooks: null } });
  const files = await rpc('server.files.list', { root: 'gcodes' });
  const unknown = await rpc('server.no.such.method');
  const pushes = notified('notify_status_update').length;
  await rpc('printer.gcode.script', { script: 'M118 moonshim says hi' });
  await p.wait(0.5);
  const echoed = notified('notify_gcode_response').some((m) => String(m.params?.[0]).includes('moonshim says hi'));
  await p.wait(1);
  const pushed = notified('notify_status_update').length - pushes;
  check(ident?.result?.connection_id > 0 && pinfo?.result?.state === 'ready'
        && subd?.result?.status?.webhooks?.state === 'ready' && Array.isArray(files?.result)
        && unknown?.error?.code === -32601 && echoed && pushed > 0,
    `Moonraker stand-in: info ${pinfo?.result?.state}, subscribed webhooks ${subd?.result?.status?.webhooks?.state}, `
    + `${files?.result?.length} files, G-code echo ${echoed}, ${pushed} status pushes in 1 s, unknown method ${unknown?.error?.code}`);

  // history and the job queue (paused, so nothing prints)
  const hist = await rpc('server.history.list', { limit: 3 });
  const totals = await rpc('server.history.totals');
  const job = await rpc('server.history.get_job', { uid: hist?.result?.jobs?.[0]?.job_id });
  let n = out.length;
  await rpc('server.job_queue.pause');
  const queued = await rpc('server.job_queue.post_job', { filenames: ['a.gcode', 'b.gcode'] });
  const jumped = await rpc('server.job_queue.jump', { job_id: queued?.result?.queued_jobs?.[1]?.job_id });
  const cleared = await rpc('server.job_queue.delete_job', { all: true });
  const queueNotes = notified('notify_job_queue_changed', n).length;
  check(hist?.result?.count >= 6 && hist?.result?.jobs?.length === 3 && totals?.result?.job_totals?.total_jobs >= 6
        && job?.result?.job?.filename && queued?.result?.queued_jobs?.length === 2
        && jumped?.result?.queued_jobs?.[0]?.filename === 'b.gcode' && cleared?.result?.queued_jobs?.length === 0 && queueNotes >= 4,
    `history ${hist?.result?.count} jobs (${totals?.result?.job_totals?.total_jobs} in totals), queue 2 added, jumped, cleared, ${queueNotes} queue notifications`);

  // power devices, REST and JSON-RPC
  n = out.length;
  const devs = await rpc('machine.device_power.devices');
  const on = await rpc('machine.device_power.post_device', { device: 'enclosure_exhaust', action: 'on' });
  const rest = JSON.parse(new TextDecoder().decode((await shim.rest('POST', '/machine/device_power/device?device=enclosure_exhaust&action=off', '', new Uint8Array())).body));
  const bad = await rpc('machine.device_power.post_device', { device: 'nope', action: 'on' });
  const powerNotes = notified('notify_power_changed', n).length;
  check(devs?.result?.devices?.length === 2 && on?.result?.enclosure_exhaust === 'on' && rest?.result?.enclosure_exhaust === 'off'
        && bad?.error?.code === 404 && powerNotes === 2,
    `power: ${devs?.result?.devices?.length} devices, on/off over JSON-RPC and REST, ${powerNotes} notifications, unknown ${bad?.error?.code}`);

  // files: copy (announced), metadata and thumbnails of a sliced file
  const g = '/home/klipper/printer_data/gcodes';
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  p.py.FS.mkdirTree(g);
  p.py.FS.writeFile(`${g}/meta_test.gcode`, `; generated by PrusaSlicer 2.8.1\n; thumbnail begin 1x1 ${png.length}\n; ${png}\n; thumbnail end\n`
    + 'G28\n; estimated printing time (normal mode) = 1h 2m 3s\n; filament used [mm] = 1234.5\n; layer_height = 0.2\n; filament_type = PETG\n');
  n = out.length;
  const copied = await rpc('server.files.copy', { source: 'gcodes/meta_test.gcode', dest: 'gcodes/sub/meta_copy.gcode' });
  const meta = await rpc('server.files.metadata', { filename: 'meta_test.gcode' });
  const thumb = await shim.rest('GET', `/server/files/gcodes/${meta?.result?.thumbnails?.[0]?.relative_path}`, '', new Uint8Array());
  const listed = (await rpc('server.files.list', { root: 'gcodes' }))?.result ?? [];
  check(copied?.result?.action === 'create_file' && notified('notify_filelist_changed', n).length === 1
        && meta?.result?.slicer === 'PrusaSlicer' && meta?.result?.estimated_time === 3723 && meta?.result?.filament_type === 'PETG'
        && thumb.status === 200 && thumb.type === 'image/png' && !listed.some((f) => f.path.includes('.thumbs')),
    `files: copy announced, metadata ${meta?.result?.slicer} ${meta?.result?.estimated_time} s ${meta?.result?.filament_type}, thumbnail ${thumb.status}, .thumbs hidden`);

  // the temperature store holds the idle printer's last 20 minutes at once
  const temps = await rpc('server.temperature_store');
  check(temps?.result?.extruder?.temperatures?.length >= 1199 && temps?.result?.heater_bed?.targets?.every((v) => v === 0),
    `temperature store: ${temps?.result?.extruder?.temperatures?.length} extruder samples at ${temps?.result?.extruder?.temperatures?.[0]} °C`);

  // Spoolman behind Moonraker: status, the active spool, the proxy
  const sst = await rpc('server.spoolman.status');
  const spools = await rpc('server.spoolman.proxy', { request_method: 'GET', path: '/v1/spool?limit=1000' });
  n = out.length;
  await rpc('server.spoolman.post_spool_id', { spool_id: 3 });
  const patched = await rpc('server.spoolman.proxy', { request_method: 'PATCH', path: '/v1/spool/3', body: { remaining_weight: 300 } });
  const made = await rpc('server.spoolman.proxy', { request_method: 'POST', path: '/v1/spool', body: { filament_id: 1, remaining_weight: 500 } });
  const v2 = await rpc('server.spoolman.proxy', { request_method: 'GET', path: '/v1/spool/999', use_v2_response: true });
  const byVendor = await rpc('server.spoolman.proxy', { request_method: 'GET', path: '/v1/filament?vendor.id=1' });
  store.spoolman.useLength(3, 1000); // a metre of 1.75 mm PLA, about 3 g
  const used = await rpc('server.spoolman.proxy', { request_method: 'GET', path: '/v1/spool/3' });
  check(sst?.result?.spoolman_connected === true && sst?.result?.spool_id === 1 && spools?.result?.length === 6
        && notified("notify_active_spool_set", n)[0]?.params?.[0]?.spool_id === 3 && patched?.result?.used_weight === 700
        && made?.result?.id === 7 && made?.result?.filament?.material === 'PLA' && made?.result?.used_weight === 500
        && v2?.result?.error?.status_code === 404 && byVendor?.result?.every((f) => f.vendor.id === 1)
        && near(used?.result?.remaining_weight, 300 - 2.98, 0.05),
    `Spoolman: ${spools?.result?.length} spools, active 1 -> 3, patched used ${patched?.result?.used_weight} g, new spool ${made?.result?.id}, `
    + `404 as ${v2?.result?.error?.status_code}, 1 m used -> ${used?.result?.remaining_weight?.toFixed(2)} g`);

  // Kiln's web interface switch, webcams, updates, a Moonraker restart
  const kinfo = await rpc('machine.kiln_os.info');
  const webui = await rpc('machine.kiln_os.post_webui', { name: 'mainsail' });
  const cam = await rpc('server.webcams.post_item', { name: 'Chamber' });
  const cams = await rpc('server.webcams.list');
  await rpc('server.webcams.delete_item', { name: 'Chamber' });
  const upd = await rpc('machine.update.status');
  await rpc('server.restart');
  await new Promise((r) => setTimeout(r, 400)); // its 300 ms are wall time
  check(kinfo?.result?.features?.includes('webui') && webui?.result?.changed === true && webui?.result?.webui === 'mainsail'
        && cam?.result?.webcam?.name === 'Chamber' && cams?.result?.webcams?.length === 1
        && upd?.result?.version_info?.kiln_os?.remote_version !== upd?.result?.version_info?.kiln_os?.version && events.includes('moonraker'),
    `Kiln OS info ${kinfo?.result?.features?.join(',')}, web interface -> ${webui?.result?.webui}, webcam added/removed, `
    + `update ${upd?.result?.version_info?.kiln_os?.version} -> ${upd?.result?.version_info?.kiln_os?.remote_version}, restart ${events.join(',')}`);
  for (const f of ['meta_test.gcode', 'sub/meta_copy.gcode']) try { p.py.FS.unlink(`${g}/${f}`); } catch { /* gone */ }
  shim.close();
  store.close();
  moonHook = () => {};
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
// Z: 10 mm above the plate where the nozzle is (the saved default mesh
// follows its shape), less the probe's trigger depth (0.05 mm: 2 kHz at
// 40 kHz per mm, world.js)
check(ok(r) && near(h[0], 130, 0.1) && near(h[1], 130, 0.1) && near(h[2], 10 + bedSurface(130, 130) - 0.05, 0.03),
  `G28: X, Y on their switches, Z on the probe pin at the bed's center (${h.map((v) => v.toFixed(3)).join(', ')})${ok(r) ? '' : `: ${last(r)}`}`);

// at the config's limits: 600 mm/s, 30,000 mm/s^2 per motor (limited_corexy)
for (const [x, y] of [[10, 200], [250, 20], [10, 20], [130, 130]]) {
  r = await gcode(`G1 X${x} Y${y} F36000`);
  await gcode('M400');
  h = head();
  check(ok(r) && !shutdown && near(h[0], x, 0.1) && near(h[1], y, 0.1),
    `travel to ${x}, ${y} at 600 mm/s${shutdown ? `: ${shutdown}` : ''}`);
  if (shutdown) process.exit(1);
}
// what the page's motor model runs on: the world's record of the last
// move (10, 20 to 130, 130), a point every lockstep step
{
  const rec = p.world.recentMotion(10);
  const left = rec.findLastIndex(([, x, y]) => Math.hypot(x - 10, y - 20) < 0.1);
  const along = rec.slice(left + 1).filter(([, x]) => x > 20 && x < 120);
  const offLine = Math.max(...along.map(([, x, y]) => Math.abs(y - 20 - ((x - 10) * 110) / 120)));
  const gap = Math.max(...rec.slice(1).map((q, i) => q[0] - rec[i][0]));
  const end = rec[rec.length - 1];
  check(left >= 0 && along.length >= 50 && offLine < 0.1 && gap < 0.0021 && near(end[1], 130, 0.1) && near(end[2], 130, 0.1),
    `recent motion: ${along.length} points along the last move, ${offLine.toFixed(3)} mm off its line, steps ${(gap * 1e3).toFixed(2)} ms apart at most`);
}

// A coarse bed mesh finds the simulated plate's shape (world.js bedSurface):
// the probed heights differ from point to point as the surface does
{
  r = await gcode('BED_MESH_CALIBRATE PROBE_COUNT=3,3 PROFILE=simtest');
  p.host.api({ id: 900, method: 'objects/query', params: { objects: { bed_mesh: ['probed_matrix', 'profile_name', 'profiles'] } } });
  let m = null;
  for (let t = 0; t < 100 && !m; t++) { await p.wait(0.05); m = apiMsgs.find((x) => x.id === 900); }
  const got = m?.result?.status?.bed_mesh?.probed_matrix ?? [];
  const xs = [0, 121, 242], ys = [0, 125, 250];
  const want = ys.map((y) => xs.map((x) => bedSurface(x, y)));
  const flat = (a) => a.flat();
  const g = flat(got), w = flat(want);
  const gm = g.reduce((a, b) => a + b, 0) / g.length, wm = w.reduce((a, b) => a + b, 0) / w.length;
  const worst = Math.max(...g.map((v, i) => Math.abs((v - gm) - (w[i] - wm))));
  check(ok(r) && g.length === 9 && worst < 0.02 && m?.result?.status?.bed_mesh?.profile_name === 'simtest',
    `bed mesh 3x3: ${g.map((v) => v.toFixed(3)).join(' ')} (the plate's shape within ${worst.toFixed(3)} mm)`);
  // the owner's saved default mesh (py/kiln_c5_user.py): the plate as the
  // probe measures it, from where Z homed (the pin at 117, 126)
  const saved = m?.result?.status?.bed_mesh?.profiles?.default?.points ?? [];
  const ref = bedSurface(117, 126);
  const off = Math.max(...saved.flatMap((row, j) => row.map((v, i) => Math.abs(v - (bedSurface(242 * i / 9, 250 * j / 9) - ref)))));
  check(saved.length === 10 && saved[0]?.length === 10 && off < 1e-5,
    `saved default mesh: 10 x 10, the simulated plate within ${off.toExponential(1)} mm`);
  await gcode('BED_MESH_CLEAR');
  await gcode('G1 Z10 F600');
  await gcode('G1 X130 Y130 F12000');
  await gcode('M400');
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

// The purge spot, 5 mm clear of the docked T3's lever, then out along -X;
// nearer T3 (Y 250) is Kiln's dock area, refused
r = await gcode('TRASH_OFFSET MOVE=1');
await gcode('M400');
h = head();
check(ok(r) && !shutdown && near(h[0], 274, 0.1) && near(h[1], 255, 0.1), `the purge spot with T0: X ${h[0].toFixed(2)}, Y ${h[1].toFixed(2)}`);
r = await gcode('G1 Y250 F600');
check(/out of range/i.test(last(r)), `from there toward T3 refused: ${last(r).slice(0, 90)}`);
r = await gcode('_KILN_LEAVE_PURGE');
await gcode('M400');
h = head();
check(ok(r) && !shutdown && near(h[0], 250, 0.1) && near(h[1], 255, 0.1), 'out of the purge spot along -X to the lane');
// The extruder's TMC2209 answers over its UART (mcu/board/tmcuart.c)
r = await gcode('DUMP_TMC STEPPER=extruder REGISTER=CHOPCONF');
check(ok(r) && /mres=4\(16usteps\)/.test(r.join(' ')), `the extruder's driver at 16 microsteps: ${r.join(' ').slice(0, 120)}`);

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
