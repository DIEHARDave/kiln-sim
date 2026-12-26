// The emulated Sovol M1D for the page. Its boards and klippy run only on the
// server (server/native/m1drun.sh); this follows the trail of their motors
// (kiln_m1d.py GET /path, /m1d-native/ on the page's server): both heads
// where the boards' steps put them, played back a moment late so the motion
// is smooth between polls, and the lines each head lays.
//
// This file may be distributed under the terms of the GNU GPLv3 license.

import type { Status } from '../sim/moonraker';
import type { PrinterProfile } from '../sim/profiles';
import { EmulatedDelta } from './emudelta';

type Vec4 = [number, number, number, number];
type Vec3 = [number, number, number];
/** time, x (left head), x1 (right head), y, z, T0's lift, e0, e1 (s, mm) */
export type M1dSample = [number, number, number, number, number, number, number, number];

/** What the 3D view shows */
export interface M1dState {
  x: number; x1: number; y: number; z: number; lift: number;
  head: number | null;     // the nozzle on the right head (0-5: T1-T6)
  docked: boolean[];       // T1-T6 in their docks
  lanes: boolean[];        // T1-T6's filament at the feeder
  spool0: boolean;
  temps: number[];         // T0-T6's nozzles (C)
}

/** GET /path */
export interface M1dPath {
  n: number;
  time: number;
  path: M1dSample[];
  state: { head: number | null; docked: boolean[]; lanes: (number | null)[]; spool0: boolean;
    boards?: Record<string, boolean>; air?: number };
}

const POLL_MS = 200;
const LATE_S = 0.5;            // how far behind the boards the view plays
const LIFT_WORK = -2.6;        // T0's lift with its nozzle down to work
// a line is laid when the filament has advanced and the nozzle moved this far
const LAY_MIN_E_MM = 0.002, LAY_MIN_XY_MM = 0.25;
// a straight run is one line, up to this long, while it bends less than this
const RUN_MM = 10, BEND_MM = 0.03;
const PLATE_Y_MAX = 315;       // past it are the docks and the purge place

interface Run { tool: number; from: Vec3; to: Vec3; t: number }

export class EmulatedM1d extends EmulatedDelta {
  m1d: M1dState | null = null;
  /** the last answer's state (the lanes, the docks), for the page's card */
  onState: (s: M1dPath['state']) => void = () => {};
  /** the control port answers */
  up = false;
  private next: number | null = null;   // the next sample to ask for
  private queue: M1dSample[] = [];
  private at: M1dSample | null = null;  // the last sample played
  private end = 0;                      // the boards' time at the last answer
  private world: M1dPath['state'] | null = null;
  private temps: number[] = Array(7).fill(0);
  private from: (Vec4 | null)[] = [null, null];  // each head: x, y, z, e laid up to
  private run: (Run | null)[] = [null, null];    // each head: the line being laid
  private speed = { v: 0, dir: [1, 0, 0, 0] as Vec4 };

  constructor(profile: PrinterProfile, private base: string) {
    super(profile);
  }

  start(): void {
    const poll = async () => {
      try {
        const r = await fetch(`${this.base}path${this.next === null ? '' : `?since=${this.next}`}`,
          { cache: 'no-store', signal: AbortSignal.timeout(5000) });
        if (!r.ok) throw new Error(String(r.status));
        this.take(await r.json() as M1dPath);
        this.up = true;
      } catch {
        this.up = false;
      }
      setTimeout(() => void poll(), this.up ? POLL_MS : 2000);
    };
    void poll();
  }

  /** An answer of the control port */
  take(p: M1dPath): void {
    // the printer started over: its clock and its trail did too
    if (p.time < this.end || (this.next !== null && p.n < this.next)) {
      this.queue = [];
      this.at = null;
      this.from = [null, null];
      this.run = [null, null];
      this.time = Math.max(0, p.time - LATE_S);
    }
    this.next = p.n;
    this.end = p.time;
    this.queue.push(...p.path);
    this.world = p.state;
    this.onState(p.state);
  }

  /** On by dt seconds of the page's time */
  advance(dt: number): void {
    if (!this.world) return;
    const late = this.end - LATE_S;
    // far off (the first answer, a tab that slept): there at once; else the
    // clock leans toward LATE_S behind
    if (Math.abs(late - this.time) > 2) this.time = Math.max(this.at?.[0] ?? 0, late);
    else this.time = Math.min(this.end, this.time + dt * Math.max(0, 1 + (late - this.time)));
    const was = this.m1d && [this.m1d.x, this.m1d.x1, this.m1d.y, this.m1d.z];
    let i = 0;
    while (i < this.queue.length && (!this.at || this.queue[i][0] <= this.time)) this.play(this.queue[i++]);
    if (i) this.queue.splice(0, i);
    if (!this.at) return;
    this.run.forEach((r, k) => { if (r && this.time - r.t > 0.3) this.finish(k); });
    // between the last sample and the next (one after a stop is no slow move)
    let s = this.at;
    const b = this.queue[0];
    if (b && b[0] - s[0] < 0.05) {
      const k = Math.max(0, (this.time - s[0]) / (b[0] - s[0]));
      s = s.map((v, j) => v + (b[j] - v) * k) as M1dSample;
    }
    const head = this.world.head === null ? null : this.world.head - 1;
    this.m1d = { x: s[1], x1: s[2], y: s[3], z: s[4], lift: s[5], head, docked: this.world.docked,
      lanes: this.world.lanes.map((l) => l !== null), spool0: this.world.spool0, temps: this.temps };
    if (was && dt > 0) {
      const dx = this.activeTool > 0 ? s[2] - was[1] : s[1] - was[0];
      const d = [dx, s[3] - was[2], s[4] - was[3]];
      const len = Math.hypot(d[0], d[1], d[2]);
      this.speed = { v: this.speed.v * 0.8 + (len / dt) * 0.2, dir: len > 1e-9 ? [d[0] / len, d[1] / len, d[2] / len, 0] : [1, 0, 0, 0] };
    }
  }

  private play(s: M1dSample): void {
    const right = this.world!.head;
    this.layHead(0, 0, [s[1], s[3], s[4] + s[5] - LIFT_WORK, s[6]]);
    this.layHead(1, right ?? -1, [s[2], s[3], s[4], s[7]]);
    this.filament = s[6] + s[7];
    this.at = s;
  }

  // Lines where a head's filament went in while it moved over the plate
  private layHead(side: number, tool: number, p: Vec4): void {
    const a = this.from[side];
    if (!a) { this.from[side] = p; return; }
    if (Math.hypot(p[0] - a[0], p[1] - a[1]) < LAY_MIN_XY_MM && Math.abs(p[2] - a[2]) < 0.05) return;
    if (p[3] - a[3] > LAY_MIN_E_MM && tool >= 0 && p[1] < PLATE_Y_MAX) {
      this.activeTool = tool;
      const from: Vec3 = [a[0], a[1], a[2]], to: Vec3 = [p[0], p[1], p[2]];
      const r = this.run[side];
      if (r && r.tool === tool && this.straight(r, to)) {
        r.to = to;
        r.t = this.time;
      } else {
        this.finish(side);
        this.run[side] = { tool, from, to, t: this.time };
      }
    } else this.finish(side);
    this.from[side] = p;
  }

  // is `to` on along the run's line?
  private straight(r: Run, to: Vec3): boolean {
    const dx = to[0] - r.from[0], dy = to[1] - r.from[1], len = Math.hypot(dx, dy);
    const mx = r.to[0] - r.from[0], my = r.to[1] - r.from[1];
    return len <= RUN_MM && len > Math.hypot(mx, my) && Math.abs(to[2] - r.from[2]) < 0.05
      && Math.abs(mx * dy - my * dx) / len < BEND_MM;
  }

  // the run into the deposits
  private finish(side: number): void {
    const r = this.run[side];
    if (!r) return;
    this.run[side] = null;
    const t = Math.max(1e-6, this.time), pos: Vec4 = [r.to[0], r.to[1], r.to[2], 0];
    this.deposits.push({ from: r.from, to: r.to, tool: r.tool, move: { printTime: t, endTime: t, positionAt: () => ({ pos }) } });
  }

  /** (Moonraker's position is not needed: the trail is finer) */
  follow(): void {}

  applyStatus(st: Status): void {
    super.applyStatus(st);
    const temp = (k: string) => (st as Record<string, Record<string, unknown> | undefined>)[k]?.temperature;
    for (let i = 0; i < 7; i++) {
      const v = temp(i ? `heater_generic Nozzle_${i}` : 'extruder');
      if (v !== undefined) this.temps[i] = Number(v);
    }
    const fan = (st as Record<string, Record<string, unknown> | undefined>)['fan_generic fan0']?.speed;
    if (fan !== undefined) this.fanSpeed = Number(fan);
  }

  livePosition(): Vec4 {
    const m = this.m1d;
    return m ? [this.activeTool > 0 ? m.x1 : m.x, m.y, m.z, 0] : [0, 0, 0, 0];
  }

  liveVelocity(): { v: number; dir: Vec4 } {
    return this.speed;
  }
}
