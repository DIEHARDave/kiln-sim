// SPDX-License-Identifier: GPL-3.0-or-later
// The Creator 5 Pro around its boards: where the head is, from the main
// board's motor angles (its motor model), and what that trips: the X
// switch on the main board, the Y switch on the toolhead board. The
// lockstep host calls update() before it lets the boards run on, so a
// switch changes within one step of the head reaching it.
//
// Copyright (C) 2026  Hunter Laux

import { AT_DOCK_MM, DOCKS, SWEEP_MM, collision } from './c5docks.js';
import { HeadPath, RecentMotion } from './headpath.js';

const TAU = Math.PI * 2;

// Kiln OS creator5.cfg: the X switch on the main board's PA15 (low when
// pressed, "!PA15", as stock's [hd_home X] and the bench reading), the Y
// switch on the toolhead board's PA15 (low when pressed, "!eboard:PA15");
// both at position 0
const PORT_A = 0;
const X_SWITCH = { port: PORT_A, pin: 15, pressed: 0 };
const Y_SWITCH = { port: PORT_A, pin: 15, pressed: 0 };

// The tool changer (Kiln OS creator5.cfg, toolchanger.cfg). On the heater
// board, per tool: the dock switch (tool in its dock) and the grip switch
// (tool held by the carriage's grip), all "^!": pressed reads low
const HEATER_PORT = { A: 0, B: 1, C: 2, D: 3 };
const pin = (name) => ({ port: HEATER_PORT[name[1]], pin: +name.slice(2), pressed: 0 });
const DOCK_SWITCH = ['PC12', 'PC4', 'PB14', 'PC5'].map(pin);
const GRIP_SWITCH = ['PC10', 'PB6', 'PD2', 'PA12'].map(pin);
// The carriage's grip motor on the toolhead board: manual_stepper
// gear_stepper, step PC14, dir PA2, 20 full steps x 16 per 0.00215841 mm;
// its endstop at the open end, !eboard:PC15 (pressed reads low)
const GRIP_STEP = { port: 2, pin: 14 }, GRIP_DIR = { port: 0, pin: 2 };
const GRIP_MM_PER_STEP = 0.00215841 / (20 * 16);
const GRIP_ENDSTOP = { port: 2, pin: 15, pressed: 0 };
const GRIP_CLOSED_MM = 0.04; // gripped past this (stock grips with +0.07)
// The extruder motor on the toolhead board (step PB14, dir PB15; Kiln OS's
// creator5.cfg: 200 x 16 x 6.5:1 per 34.94 mm): it pushes the held tool's
// filament, whose motion sensor's encoder (heater board PA15, PB13, PB11,
// PB12, [filament_motion_sensor motion_t0-3]) gives an edge per ENCODER_MM
// (the real one's resolution is not known)
const E_STEP = { port: 1, pin: 14 }, E_DIR = { port: 1, pin: 15 };
export const E_MM_PER_STEP = 34.94 / (200 * 16 * 6.5);
const ENCODER = [[0, 15], [1, 13], [1, 11], [1, 12]].map(([port, p]) => ({ port, pin: p }));
const ENCODER_MM = 1;
// The docks as bodies the carriage can hit: c5docks.js
const EV_GPIO_LEVEL = 1;
// The probe pin's oscillator on the toolhead board's frequency counter
// (creator5_pin_probe.py, the tested unit): about 1.582 MHz at rest, the
// frequency rising with the push, up to +28 kHz under a firm one; Kiln's
// trigger is at rest + 2 kHz. Here it rises 40 kHz per mm the bed pushes
// the pin in (assumed), from where the bed meets the pin (world Z 0)
const PROBE_REST_HZ = 1.582e6, PROBE_HZ_PER_MM = 40000, PROBE_MAX_HZ = 28000;
// The probe pin's place from the nozzle (probe-kiln.cfg x_offset, y_offset)
const PIN_OFFSET = [-13, -4];

/**
 * How far the bed's surface is above world Z 0 at (x, y), in mm: a plate is
 * never flat. Here a slight tilt and a shallow bowl, about 0.2 mm from the
 * lowest point to the highest (assumed, a plausible used plate), so a bed
 * mesh has a shape to find.
 */
export function bedSurface(x, y) {
  const u = (x - 121) / 121, v = (y - 125) / 125;
  return 0.06 * u - 0.04 * v + 0.08 * (u * u + v * v) - 0.05;
}

export class C5World {
  /**
   * @param {object} o
   * @param {import('./kilnboard.js').KilnBoard | import('./wasmboard.js').WasmBoard} o.main  the main board (motors, X switch)
   * @param {import('./kilnboard.js').KilnBoard | import('./wasmboard.js').WasmBoard} o.eboard  the toolhead board (Y switch)
   * @param {number[]} [o.origin]  where the head is at power-on (mm): the firmware can't know
   * @param {{a: number, b: number, z: number}} [o.rd]  mm per motor turn (creator5.cfg)
   * @param {import('./kilnboard.js').KilnBoard | import('./wasmboard.js').WasmBoard} [o.heater]  the heater board (dock and grip switches):
   *   without it, no tool changer
   * @param {number[][]} [o.docks]  the carriage's X, Y at each tool's dock
   * @param {{noGrip?: boolean, missing?: number[]}} [o.faults]  faults to test with
   * @param {boolean} [o.forward]  keep the toolhead board's events for takeEboardEvents()
   * @param {{ update(): void }} [o.thermal]  the heaters, for boards that don't model them (thermal.js)
   * @param {boolean} [o.probe]  drive the toolhead's probe frequency (boards with Kiln's frequency counter)
   * @param {boolean} [o.path]  keep the head's path and filament for takePath() (needs the heater board:
   *   the extruder's steps are counted with the tool changer's), and its last seconds for recentMotion()
   */
  constructor({ main, eboard, heater, origin = [155, 130, 10], rd = { a: 40.318, b: 40.484, z: 8 / 2.4 },
                docks = DOCKS.map((d) => [...d]), faults = {}, forward = false, thermal, probe = false, path = false }) {
    this.thermal = thermal;
    this.probe = probe;
    this.forward = forward;
    this.forwarded = [];
    this.path = path ? new HeadPath() : null;
    this.recent = path ? new RecentMotion() : null;
    this.main = main;
    this.eboard = eboard;
    this.heater = heater;
    this.origin = origin;
    this.rd = rd;
    this.switches = { x: null, y: null };
    // the tool changer: carriage positions at the four docks (the first
    // unit's, docs/creator5/stock-klipper.md), each tool in its dock
    this.docks = docks;
    this.tools = docks.map(() => ({ held: false, released: null }));
    // faults to test with: noGrip (closing the grip takes no tool),
    // missing: [n...] (those docks are empty)
    this.faults = { noGrip: false, missing: [], ...faults };
    this.grip = { mm: 0, dir: 1 };
    this.extruder = { mm: 0, dir: 1, encoderAt: 0, level: [0, 0, 0, 0] };
    this.updates = 0;
    this.log = [];
    this.collisions = [];
    this._last = null;
    this._colliding = null;
  }

  // What the carriage at (x, y) hits now, or null (c5docks.js)
  _collision(x, y) {
    return collision(x, y, {
      held: this.heldTool(),
      docked: this.tools.map((t, i) => !t.held && !this.faults.missing.includes(i)),
      docks: this.docks,
    });
  }

  // Check the path from the last sampled position, so a fast move can't
  // skip over a dock between two samples
  _checkCollisions(x, y) {
    const last = this._last || [x, y];
    this._last = [x, y];
    const steps = Math.max(1, Math.ceil(Math.hypot(x - last[0], y - last[1]) / SWEEP_MM));
    for (let k = 1; k <= steps; k++) {
      const px = last[0] + ((x - last[0]) * k) / steps, py = last[1] + ((y - last[1]) * k) / steps;
      const what = this._collision(px, py);
      if (what && what !== this._colliding) {
        const msg = `COLLISION at X ${px.toFixed(1)} Y ${py.toFixed(1)}: ${what}`;
        this.collisions.push(msg);
        this.log.push(msg);
      }
      this._colliding = what;
      if (what) break;
    }
  }

  // The toolhead board's outputs since the last update: the grip motor's
  // steps. (This reads the toolhead board's event ring: its only reader.)
  _gripSteps() {
    for (const [, type, port, index, value] of this._eboardEvents()) {
      if (type !== EV_GPIO_LEVEL) continue;
      if (port === GRIP_DIR.port && index === GRIP_DIR.pin) this.grip.dir = value ? 1 : -1;
      else if (port === GRIP_STEP.port && index === GRIP_STEP.pin && value) {
        this.grip.mm += this.grip.dir * GRIP_MM_PER_STEP;
      } else if (port === E_DIR.port && index === E_DIR.pin) this.extruder.dir = value ? 1 : -1;
      else if (port === E_STEP.port && index === E_STEP.pin && value) {
        this.extruder.mm += this.extruder.dir * E_MM_PER_STEP;
      }
    }
  }

  // The toolhead board's events since the last update, kept for whoever
  // else wants them (the page: the extruder's steps), as the world is
  // their only reader
  _eboardEvents() {
    const evs = this.eboard.readEvents();
    if (this.forward) {
      for (const e of evs) this.forwarded.push(e);
      if (this.forwarded.length > 200000) this.forwarded.splice(0, this.forwarded.length - 200000);
    }
    return evs;
  }

  /** The toolhead board's events since the last call (forward: true) */
  takeEboardEvents() {
    return this.forwarded.splice(0);
  }

  _atDock(i, x, y) {
    const [dx, dy] = this.docks[i];
    return Math.abs(x - dx) < AT_DOCK_MM && Math.abs(y - dy) < AT_DOCK_MM;
  }

  // Tools follow the grip: closing it at a dock takes that dock's tool,
  // opening it at a dock leaves the held tool there
  _toolChanger(x, y) {
    if (!this.heater) {
      this._eboardEvents();
      return;
    }
    this._gripSteps();
    const closed = this.grip.mm > GRIP_CLOSED_MM;
    this.tools.forEach((t, i) => {
      const atDock = this._atDock(i, x, y);
      const missing = this.faults.missing.includes(i);
      if (!t.held && closed && atDock && t.released !== true && !this.faults.noGrip && !missing) {
        t.held = true;
        this.log.push(`T${i} gripped at its dock`);
      } else if (t.held && !closed && atDock) {
        t.held = false;
        t.released = true; // grip switch stays closed until the carriage leaves
        this.log.push(`T${i} released in its dock`);
      }
      if (t.released && !atDock) t.released = null;
      if (t.held && !closed && !atDock) {
        // the grip opened away from the docks: the tool would fall
        t.held = false;
        this.log.push(`T${i} DROPPED: grip opened at ${x.toFixed(1)}, ${y.toFixed(1)}`);
      }
      const inDock = (!t.held || atDock) && !missing;
      const gripped = t.held || t.released === true;
      this._set(`dock${i}`, this.heater, DOCK_SWITCH[i], inDock);
      this._set(`grip${i}`, this.heater, GRIP_SWITCH[i], gripped);
    });
    this._set('gripEnd', this.eboard, GRIP_ENDSTOP, this.grip.mm <= 0);
    // the held tool's filament moves with the motor: its encoder turns
    const e = this.extruder, held = this.heldTool();
    while (Math.abs(e.mm - e.encoderAt) >= ENCODER_MM) {
      e.encoderAt += Math.sign(e.mm - e.encoderAt) * ENCODER_MM;
      if (held >= 0) {
        e.level[held] ^= 1;
        this.heater.setInput(ENCODER[held].port, ENCODER[held].pin, e.level[held]);
      }
    }
  }

  /** The tool on the carriage (0-3), or -1 */
  heldTool() {
    return this.tools.findIndex((t) => t.held);
  }

  /** The head (x, y) and the bed's height (z), in mm */
  position() {
    // CoreXY: stepper_x is motor A (a = x + y), stepper_y motor B
    // (b = x - y, its dir inverted in the config), as the 3D view has it
    const [ta, tb, tz] = this.main.motorAngles();
    const a = (ta / TAU) * this.rd.a;
    const b = (-tb / TAU) * this.rd.b;
    const z = (tz / TAU) * this.rd.z;
    return [this.origin[0] + (a + b) / 2, this.origin[1] + (a - b) / 2, this.origin[2] + z];
  }

  _set(name, board, sw, pressed) {
    // on change, and now and then anyway (a board's reset sets its inputs
    // back to their power-on levels)
    if (this.switches[name] === pressed && this.updates % 64) return;
    this.switches[name] = pressed;
    board.setInput(sw.port, sw.pin, pressed ? sw.pressed : 1 - sw.pressed);
  }

  /** Bring the boards' inputs up to the head's position */
  update() {
    this.updates++;
    const [x, y] = this.position();
    this._set('x', this.main, X_SWITCH, x <= 0);
    this._set('y', this.eboard, Y_SWITCH, y <= 0);
    if (this.probe) {
      // the pin pushed in by the bed's surface under it
      const [hx, hy, hz] = this.position();
      const push = Math.max(0, bedSurface(hx + PIN_OFFSET[0], hy + PIN_OFFSET[1]) - hz);
      this.eboard.setFrequency(PROBE_REST_HZ + Math.min(PROBE_MAX_HZ, push * PROBE_HZ_PER_MM));
    }
    this.thermal?.update();
    this._toolChanger(x, y);
    if (this.heater) this._checkCollisions(x, y);
    if (this.path) {
      const [, , z] = this.position();
      const t = this.main.parkTime() / 1e9;
      this.path.add(t, x, y, z, this.extruder.mm);
      this.recent.add(t, x, y);
    }
  }

  /** The head's last `seconds` (path: true), every step: [t s, x, y] */
  recentMotion(seconds) {
    return this.recent ? this.recent.last(seconds) : [];
  }

  /** The head's path since the last call (path: true): [t s, x, y, z, filament mm] corners */
  takePath() {
    return this.path ? this.path.take() : [];
  }
}
