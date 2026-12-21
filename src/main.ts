// Kiln printer simulator: the page. A simulated printer, its 3D view and
// its touchscreen, on one clock.
//
// Copyright (C) 2026  Hunter Laux
// This file may be distributed under the terms of the GNU GPLv3 license.

import './style.css';
import './panel/panel.css';
import { Panel } from './panel/panel';
import { SimMoonraker } from './sim/moonraker';
import { SimPrinter } from './sim/printer';
import { FLSUN_DELTAS, PROFILES, PrinterProfile } from './sim/profiles';
import { calibrationCube, spiralVase } from './sim/samples';
import { MotorLab } from './motor/motorlab';
import { PrinterScene } from './view/scene';
import type { Transport } from './sim/moonraker';
import { EmulatedPrinter, KlippyTransport } from './emu/emuprinter';
import { EmulatedDelta } from './emu/emudelta';
import { startSession, type Session } from './emu/session';
import { Cards, ICONS, consoleCard } from './cards';

const SPEEDS = [1, 5, 20, 100];
// the emulated printers': x real time, and 0 for as fast as it goes
const EMU_SPEEDS = [1, 2, 5, 10];

function makePrinter(profile: PrinterProfile): SimPrinter {
  const p = new SimPrinter(profile);
  const cx = (Math.max(0, profile.min[0]) + profile.max[0]) / 2;
  const cy = (Math.max(0, profile.min[1]) + profile.max[1]) / 2;
  p.addFile('calibration_cube_20mm.gcode', calibrationCube(cx, cy, 20, 20));
  p.addFile('spiral_vase.gcode', spiralVase(cx, cy, 25, 60));
  p.addFile('quick_cube_10mm.gcode', calibrationCube(cx, cy, 10, 3));
  return p;
}

const params = new URLSearchParams(location.search);
// ?engine=emulated: the Creator 5 Pro's real firmware (stage B, motor
// control) on the emulated board, with klippy in lockstep (src/emu/);
// with &printer=flsunt1 or flsunv400, an FLSun delta's (kiln-flsun-t1,
// kiln-flsun-v400)
const emulated = params.get('engine') === 'emulated';
const deltaProfile = emulated
  ? FLSUN_DELTAS.find((p) => p.id === params.get('printer')) : undefined;
let profile = emulated
  ? (deltaProfile ?? PROFILES.find((p) => p.id === 'creator5pro')!)
  : PROFILES.find((p) => p.id === params.get('printer')) ?? PROFILES[0];
// the printers the emulated page can boot: the Creator 5 Pro, the deltas
const EMULATED_PROFILES = [PROFILES.find((p) => p.id === 'creator5pro')!, ...FLSUN_DELTAS];
let speed = params.has('speed') ? Number(params.get('speed')) || 0 : (emulated ? 1 : 5);
if (!emulated && !speed) speed = 5;
let paused = false;
let printer = makePrinter(profile);
const moon = new SimMoonraker(printer);
const emu = emulated && !deltaProfile ? new EmulatedPrinter(profile) : null;
const delta = deltaProfile ? new EmulatedDelta(profile) : null;
const klippy = emulated ? new KlippyTransport() : null;
const transport: Transport = klippy ?? moon;
let session: Session | null = null;
let emuStage = '';

const canvas = document.getElementById('view') as HTMLCanvasElement;
const scene = new PrinterScene(canvas);
if (params.has('debug')) (window as unknown as { kilnScene: PrinterScene }).kilnScene = scene; // ?debug: the 3D scene from the console
// ?debug: the printer's 3D model as binary glTF (base64), for a static viewer
if (params.has('debug'))
  (window as unknown as { kilnExportGLB: () => Promise<string> }).kilnExportGLB = async () => {
    const { GLTFExporter } = await import('three/examples/jsm/exporters/GLTFExporter.js');
    const model = (scene as unknown as { model: { root: import('three').Object3D } | null }).model;
    const root = model ? model.root : scene.scene;
    // an InstancedMesh with no instances exports null accessors: leave it out
    const hidden: import('three').Object3D[] = [];
    root.traverse((o) => {
      const im = o as import('three').InstancedMesh;
      if (im.isInstancedMesh && im.count === 0 && o.visible) { o.visible = false; hidden.push(o); }
    });
    const buf = (await new GLTFExporter().parseAsync(root, { binary: true })) as ArrayBuffer;
    for (const o of hidden) o.visible = true;
    let s = '';
    const u = new Uint8Array(buf);
    for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
    return btoa(s);
  };
scene.setPrinter((emu ?? delta) ? ((emu ?? delta) as unknown as SimPrinter) : printer);
printer.onReset = () => scene.resetPart();

const screenHost = document.getElementById('screen') as HTMLElement;
const panel = new Panel(screenHost, transport, {
  profiles: (emulated ? EMULATED_PROFILES : PROFILES).map((p) => ({ id: p.id, name: p.name })),
  profileId: profile.id,
  speeds: emulated ? EMU_SPEEDS : SPEEDS,
  speed,
  onProfile(id) {
    if (emulated) openPrinter(true, id);
    else switchProfile(id);
  },
  onSpeed(s) {
    setSpeed(s);
  },
  onFilamentColor(c) {
    scene.setFilamentColor(parseInt(c.slice(1), 16));
  },
});

// The right column's cards: the screen, klippy's console, the settings
const cards = new Cards(document.getElementById('cards') as HTMLElement,
                        document.getElementById('cards-menu-host') as HTMLElement);
const screenCard = cards.add('screen', 'Screen', ICONS.screen);
screenCard.body.append(document.getElementById('device') as HTMLElement,
                       document.querySelector('.screen-note') as HTMLElement);
consoleCard(cards.add('console', 'Console', ICONS.console), transport);
const settingsCard = cards.add('settings', 'Settings', ICONS.settings);
// Kiln's motor control (the Creator 5's): not on the deltas' stepper drivers
if (!deltaProfile) new MotorLab(cards.add('motor', 'Motor model', ICONS.motor).body, () => printer);

// The real HelixScreen (helix/) on an emulated printer: always on the
// printer (Moonraker on its klippy, each version's screen on Moonraker),
// so switching what the bezel shows (the page's panel or HelixScreen, and
// which version) never touches the printer. ?helix opens on HelixScreen.
const HELIX_VERSIONS = [
  ['kiln', 'Kiln OS (1.2.0-beta.1)'],
  ['dev', 'Dev'],
] as const;
type HelixVersion = (typeof HELIX_VERSIONS)[number][0];
let screenView: 'sim' | 'helix' = emulated && (params.has('helix') || localStorage.getItem('kiln-sim.screen') === 'helix') ? 'helix' : 'sim';
let helixVersion: HelixVersion = localStorage.getItem('kiln-sim.helixVersion') === 'dev' ? 'dev' : 'kiln';
let panelSize = { w: 800, h: 480 };
let helixFrame: HTMLIFrameElement | null = null;
const screenNote = document.querySelector('.screen-note') as HTMLElement;
const SIM_NOTE = screenNote.textContent ?? '';
function showScreen(): void {
  const helix = emulated && screenView === 'helix';
  panelSize = helix ? profile.screen : { w: 800, h: 480 };
  screenHost.style.display = helix ? 'none' : '';
  const bezel = screenHost.parentElement as HTMLElement;
  if (helix) {
    const src = `/helixscreen/${helixVersion}/${panelSize.w}x${panelSize.h}/`;
    if (!helixFrame) {
      helixFrame = document.createElement('iframe');
      helixFrame.className = 'helix-frame';
      helixFrame.title = 'HelixScreen';
      bezel.appendChild(helixFrame);
    }
    helixFrame.width = String(panelSize.w);
    helixFrame.height = String(panelSize.h);
    if (helixFrame.getAttribute('src') !== src) helixFrame.src = src;
    helixFrame.style.display = '';
    screenNote.textContent = 'The real HelixScreen, on a real Moonraker serving this printer\'s klippy (helix/). ';
    // the same screen on its own, in a window or on another device
    const open = document.createElement('a');
    open.href = src;
    open.target = '_blank';
    open.rel = 'noopener';
    open.textContent = 'Open it in its own window';
    screenNote.append(open, '.');
  } else {
    if (helixFrame) helixFrame.style.display = 'none';
    screenNote.textContent = SIM_NOTE;
  }
  bezel.style.width = `${panelSize.w + 32}px`;
  bezel.style.height = `${panelSize.h + 32}px`;
  screenCard.setStatus(helix ? `HelixScreen, ${HELIX_VERSIONS.find((v) => v[0] === helixVersion)![1]}` : 'The page\'s panel');
}
if (emulated) {
  // Sim screen | HelixScreen, in the Screen card's header
  const seg = document.createElement('span');
  seg.className = 'card-seg';
  seg.setAttribute('role', 'radiogroup');
  seg.setAttribute('aria-label', 'Screen');
  for (const [v, label] of [['sim', 'Sim screen'], ['helix', 'HelixScreen']] as const) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = label;
    b.setAttribute('role', 'radio');
    const mark = () => seg.querySelectorAll('button').forEach((x, k) => {
      const on = (k === 0 ? 'sim' : 'helix') === screenView;
      x.classList.toggle('on', on);
      x.setAttribute('aria-checked', String(on));
    });
    b.addEventListener('click', () => {
      screenView = v;
      localStorage.setItem('kiln-sim.screen', v);
      showScreen();
      mark();
      layout();
    });
    seg.appendChild(b);
    queueMicrotask(mark);
  }
  screenCard.tools.appendChild(seg);
}
showScreen();

// A simulated printer: switch in place
function switchProfile(id: string): void {
  profile = PROFILES.find((p) => p.id === id) ?? profile;
  printer = makePrinter(profile);
  printer.onReset = () => scene.resetPart();
  moon.attach(printer);
  scene.setPrinter(printer);
  panel.printerChanged();
  updateTitle();
}

// An emulated printer, or a switch between the engines: each emulated
// printer boots its own board and klippy, so reload the page on it
function openPrinter(emu: boolean, id: string): void {
  if (emu === emulated && id === profile.id) return;
  if (emu) params.set('engine', 'emulated');
  else {
    params.delete('engine');
    params.delete('helix'); // the real HelixScreen is on emulated printers only
    params.delete('config'); // and Kiln OS's config
  }
  params.set('printer', id);
  location.search = params.toString();
}

// The printer picker in the top bar: every printer the page can show
const picker = document.getElementById('printer-pick') as HTMLSelectElement;
for (const [label, list, engine] of [
  ['Simulated', PROFILES, 'sim'],
  ['Emulated firmware', EMULATED_PROFILES, 'emu'],
] as const) {
  const group = document.createElement('optgroup');
  group.label = label;
  for (const p of list) {
    const o = document.createElement('option');
    o.value = `${engine}:${p.id}`;
    o.textContent = engine === 'emu' ? `${p.name}: emulated firmware` : p.name;
    group.appendChild(o);
  }
  picker.appendChild(group);
}
picker.addEventListener('change', () => {
  const [engine, id] = picker.value.split(':');
  if (engine === 'sim' && !emulated) switchProfile(id);
  else openPrinter(engine === 'emu', id);
});
function updateTitle(): void {
  picker.value = `${emulated ? 'emu' : 'sim'}:${profile.id}`;
}
updateTitle();

// Kiln OS's own config: the deltas' default (their PRINT_START, macros
// and extras; ?config=stock for the bare hardware config), the Creator 5's
// with ?config=kiln (its tool changer)
const kilnConfig = deltaProfile
  ? !!deltaProfile.board?.kilnConfig && params.get('config') !== 'stock'
  : params.get('config') === 'kiln';

// The simulation's pace: the speed (x real time; 0 on an emulated printer:
// as fast as it goes) and pause, for the page's printer or the emulated one
function paceText(): string {
  if (paused) return 'paused';
  if (!speed) return 'as fast as it goes';
  return speed === 1 ? 'real time' : `${speed}× real time`;
}
const paceListeners: (() => void)[] = [];
function applyPace(): void {
  session?.setPace(speed, paused);
  panel.setSpeed(speed);
  settingsCard.setStatus(paceText());
  paceListeners.forEach((f) => f());
}
function setSpeed(s: number): void {
  speed = s;
  applyPace();
}

// The Settings card
function settingRow(label: string, control: HTMLElement, note = ''): void {
  const row = document.createElement('div');
  row.className = 'set-row';
  const l = document.createElement('span');
  l.className = 'set-label';
  l.textContent = label;
  row.append(l, control);
  if (note) {
    const n = document.createElement('small');
    n.textContent = note;
    row.appendChild(n);
  }
  settingsCard.body.appendChild(row);
}
function segment(options: readonly (readonly [string, string])[], value: () => string, pick: (v: string) => void, label: string): HTMLElement {
  const seg = document.createElement('span');
  seg.className = 'card-seg';
  seg.setAttribute('role', 'radiogroup');
  seg.setAttribute('aria-label', label);
  const mark = () => seg.querySelectorAll('button').forEach((b) => {
    const on = b.dataset.v === value();
    b.classList.toggle('on', on);
    b.setAttribute('aria-checked', String(on));
  });
  for (const [v, text] of options) {
    const b = document.createElement('button');
    b.type = 'button';
    b.dataset.v = v;
    b.textContent = text;
    b.setAttribute('role', 'radio');
    b.addEventListener('click', () => { pick(v); mark(); });
    seg.appendChild(b);
  }
  mark();
  paceListeners.push(mark);
  return seg;
}
{
  const speeds = emulated ? [...EMU_SPEEDS, 0] : SPEEDS;
  settingRow('Speed', segment(speeds.map((v) => [String(v), v ? `${v}×` : 'Max'] as const),
    () => String(speed), (v) => setSpeed(Number(v)), 'Simulation speed'),
    emulated ? 'The printer\'s time against the wall clock (Max: as fast as the emulation goes)' : '');
  const pause = document.createElement('button');
  pause.type = 'button';
  pause.className = 'set-button';
  const label = () => { pause.textContent = paused ? 'Resume' : 'Pause'; pause.classList.toggle('on', paused); };
  pause.addEventListener('click', () => { paused = !paused; applyPace(); });
  paceListeners.push(label);
  label();
  settingRow('Simulation', pause, emulated ? 'Holds the whole printer still: firmware, klippy and its clock' : '');
  if (emulated) {
    settingRow('HelixScreen', segment(HELIX_VERSIONS, () => helixVersion, (v) => {
      helixVersion = v as HelixVersion;
      localStorage.setItem('kiln-sim.helixVersion', v);
      showScreen();
      layout();
    }, 'HelixScreen version'), 'Every version runs all the time: switching changes only what the screen shows');
    const hasKiln = deltaProfile ? !!deltaProfile.board?.kilnConfig : true;
    if (hasKiln) {
      settingRow('Printer config', segment([['kiln', 'Kiln OS'], ['stock', 'Bare hardware']] as const,
        () => (kilnConfig ? 'kiln' : 'stock'), (v) => {
          if ((v === 'kiln') === kilnConfig) return;
          const state = String((klippy as KlippyTransport).statusOf('print_stats')?.state ?? '');
          if ((state === 'printing' || state === 'paused')
              && !confirm('A print is running. Changing the config restarts the printer and ends it. Change it?')) return;
          params.set('config', v);
          location.search = params.toString().replace(/helix=(&|$)/, 'helix$1');
        }, 'Printer config'), 'Kiln OS\'s own config (PRINT_START, macros, extras) or the bare hardware one. Changing it restarts the printer');
    }
  }
  settingsCard.setStatus(paceText());
}

// Readout over the 3D view: speed, the CoreXY motors, the clock
const readout = document.getElementById('readout') as HTMLElement;
function updateReadout(): void {
  if (emu) return updateEmuReadout(emu);
  if (delta) return updateDeltaReadout(delta);
  const vel = printer.liveVelocity();
  const v = vel.v;
  const vx = v * vel.dir[0];
  const vy = v * vel.dir[1];
  const rd = profile.rotationDistance.ab;
  const stepsPerRev = profile.fullSteps * profile.microsteps;
  const a = (vx + vy) / rd; // rev/s
  const b = (vx - vy) / rd;
  const cap = profile.speedCap;
  const motorMax = Math.max(Math.abs(a), Math.abs(b)) * rd; // belt speed of the faster motor
  const over = cap > 0 && motorMax > cap;
  readout.innerHTML = `
    <div><span>Toolhead</span><b>${v.toFixed(0)} mm/s</b></div>
    <div><span>Motor A</span><b>${a.toFixed(2)} rev/s</b><small>${((Math.abs(a) * stepsPerRev) / 1000).toFixed(1)} kHz</small></div>
    <div><span>Motor B</span><b>${b.toFixed(2)} rev/s</b><small>${((Math.abs(b) * stepsPerRev) / 1000).toFixed(1)} kHz</small></div>
    ${cap > 0 ? `<div class="${over ? 'over' : ''}"><span>Belt, fastest motor</span><b>${motorMax.toFixed(0)} mm/s</b><small>open-loop cap ${cap}</small></div>` : ''}
    <div><span>Printer time</span><b>${printer.time.toFixed(1)} s</b><small>${paceText()}</small></div>`;
}

// The emulated printer's readout: the motors as the emulated chip drives
// them, the printer's clock
function updateEmuReadout(e: EmulatedPrinter): void {
  const st = (klippy as KlippyTransport).statusOf('webhooks');
  const state = emuStage || String(st?.state ?? 'starting');
  const turns = e.angles.map((a) => a / (Math.PI * 2));
  readout.innerHTML = `
    <div><span>Firmware</span><b>3 MCUs, emulated</b><small>${state}</small></div>
    <div><span>Motor A</span><b>${turns[0].toFixed(3)} rev</b></div>
    <div><span>Motor B</span><b>${turns[1].toFixed(3)} rev</b></div>
    <div><span>Motor Z</span><b>${turns[2].toFixed(3)} rev</b></div>
    <div><span>Printer time</span><b>${e.time.toFixed(1)} s</b><small>${paceText()}</small></div>`;
}

// The emulated delta's readout: the carriages and the nozzle where the
// emulated board's steps put them, the printer's clock
function updateDeltaReadout(d: EmulatedDelta): void {
  const st = (klippy as KlippyTransport).statusOf('webhooks');
  const state = emuStage || String(st?.state ?? 'starting');
  const p = d.livePosition();
  const [a, b, c] = d.carriages;
  readout.innerHTML = `
    <div><span>Firmware</span><b>1 MCU</b><small>${state}</small></div>
    <div><span>Carriage A</span><b>${a.toFixed(1)} mm</b></div>
    <div><span>Carriage B</span><b>${b.toFixed(1)} mm</b></div>
    <div><span>Carriage C</span><b>${c.toFixed(1)} mm</b></div>
    <div><span>Nozzle Z</span><b>${p[2].toFixed(2)} mm</b><small>X ${p[0].toFixed(1)} Y ${p[1].toFixed(1)}</small></div>
    <div><span>Filament</span><b>${d.filament.toFixed(1)} mm</b></div>
    <div><span>Printer time</span><b>${d.time.toFixed(1)} s</b><small>${paceText()}</small></div>`;
}

// Drop G-code anywhere on the page. dragleave also fires when the pointer
// crosses into a child element: count enters and leaves, so the highlight
// stays on while a file is anywhere over the page
let dragDepth = 0;
const isFileDrag = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes('Files');
window.addEventListener('dragenter', (e) => {
  if (!isFileDrag(e)) return;
  dragDepth++;
  document.body.classList.add('dropping');
});
window.addEventListener('dragover', (e) => {
  if (!isFileDrag(e)) return;
  e.preventDefault();
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
});
window.addEventListener('dragleave', (e) => {
  if (!isFileDrag(e)) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) document.body.classList.remove('dropping');
});
window.addEventListener('drop', async (e) => {
  if (!isFileDrag(e)) return;
  e.preventDefault();
  dragDepth = 0;
  document.body.classList.remove('dropping');
  const files = Array.from(e.dataTransfer?.files || []);
  const gcode = files.filter((f) => /\.(gcode|gco|g)$/i.test(f.name));
  if (gcode.length < files.length) panel.notify('Only G-code files (.gcode, .gco, .g) can be added');
  for (const f of gcode) await panel.upload(f);
  if (gcode.length) panel.show('print');
});

// Sizes: the canvas fills its box; the screen scales to its column
const stage = document.getElementById('stage') as HTMLElement;
const device = document.getElementById('device') as HTMLElement;
function layout(): void {
  const r = canvas.parentElement!.getBoundingClientRect();
  scene.resize(Math.max(1, r.width), Math.max(1, r.height));
  const col = device.parentElement!;
  const scale = Math.min(1, (col.clientWidth - 32) / (panelSize.w + 32));
  device.style.setProperty('--scale', String(scale));
  device.style.width = `${(panelSize.w + 32) * scale}px`;
  device.style.height = `${(panelSize.h + 32) * scale}px`;
}
new ResizeObserver(layout).observe(stage);
layout();

// One clock: the printer, the transport, the view
let last = performance.now();
let publishAt = 0;
function frame(now: number): void {
  const dt = Math.min(0.1, (now - last) / 1000);
  last = now;
  let simDt = emu || delta || paused ? 0 : dt * speed;
  if (delta && session) delta.poll(session.board);
  if (emu && session) {
    emu.ingest(session.board.readEvents());
    // the toolhead board's events come from the world (onWorld below)
    session.boards['kiln-c5-heaterboard']?.readEvents(); // drained (klippy reports the temperatures)
  }
  while (simDt > 0) {
    const h = Math.min(0.05, simDt);
    printer.tick(h);
    simDt -= h;
  }
  if (now >= publishAt) {
    if (!emulated) moon.publish();
    updateReadout();
    publishAt = now + 100;
  }
  scene.update(dt);
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);

// for the console and tests
Object.assign(window as unknown as Record<string, unknown>, { sim: { get printer() { return printer; }, moon, scene, panel, emu, delta, klippy } });

// An emulated FLSun delta: its one board and klippy
if (delta && klippy && deltaProfile?.board) {
  startSession({
    ...deltaProfile.board,
    // Kiln OS's own config (its PRINT_START and macros), unless ?config=stock
    config: kilnConfig && deltaProfile.board.kilnConfig ? deltaProfile.board.kilnConfig : deltaProfile.board.config,
    printerName: `${deltaProfile.name} (sim)`,
    rate: speed,
    bridge: true, // a real Moonraker and HelixScreen on this klippy (helix/), when they run
    onStage: (s) => { emuStage = s; if (s) klippy.console(s, 'response'); },
    onLog: (s) => console.log('[klippy]', s),
    onResponse: (s) => klippy.console(s, s.startsWith('!!') ? 'error' : 'response'),
    onStatus: (st) => { emuStage = ''; klippy.push(st); delta.applyStatus(st); },
    onExit: (r) => { emuStage = `klippy exited (${String(r)})`; },
  }).then((s) => {
    session = s;
    if (paused) s.setPace(speed, paused);
    klippy.time = s.time;
    klippy.connect(s.gcode, s.addFile);
  }, (e) => { emuStage = `could not start: ${e}`; });
}

// The emulated printer: boot the board and klippy
if (emulated && emu && klippy) {
  const log = (s: string) => console.log('[klippy]', s);
  startSession({
    image: '/fw/mainboard-stageb.bin',
    boards: [
      { machine: 'kiln-c5-heaterboard', image: '/fw/heaterboard.bin', path: '/dev/kiln-heater' },
      { machine: 'kiln-c5-eboard', image: '/fw/eboard.bin', path: '/dev/kiln-eboard' },
    ],
    // ?config=kiln: Kiln OS's own Creator 5 config, the tool changer on
    // (home with G28 X Y; Z can't home without a probe on Kiln's firmware)
    config: kilnConfig ? '/config/c5-kiln-toolchange-live.cfg' : '/config/c5-stage-b.cfg',
    printerName: `${profile.name} (sim)`,
    rate: speed,
    bridge: true, // a real Moonraker and HelixScreen on this klippy (helix/), when they run
    onStage: (s) => { emuStage = s; if (s) klippy.console(s, 'response'); },
    onLog: log,
    onResponse: (s) => klippy.console(s, s.startsWith('!!') ? 'error' : 'response'),
    onStatus: (st) => { emuStage = ''; klippy.push(st); emu.applyStatus(st); },
    onExit: (r) => { emuStage = `klippy exited (${String(r)})`; },
    onWorld: (w) => {
      emu.ingestEboard(w.events);
      emu.activeTool = w.tool;
      for (const l of w.log) klippy.console(`world: ${l}`, 'response');
    },
  }).then((s) => {
    session = s;
    if (paused) s.setPace(speed, paused);
    klippy.time = s.time;
    klippy.connect(s.gcode, s.addFile);
  }, (e) => { emuStage = `could not start: ${e}`; });
}
