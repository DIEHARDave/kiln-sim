// SPDX-License-Identifier: GPL-3.0-or-later
// The head's path as the world sees it, every lockstep step: where the
// head went and how much filament went in on the way, kept as the
// corners of that path. The page draws the deposits from it, so the
// lines follow the head at any speed (the world's posts to the page
// come every 50 ms of wall time: at 20x a second of printing).
//
// Copyright (C) 2026  Hunter Laux

// a point stays when it is this far (mm) off the straight line between
// the corners either side of it; filament counts as distance, FILAMENT_WEIGHT
// mm of path per mm of filament (a start or stop of the extrusion on a
// straight line is a corner too)
const TOLERANCE_MM = 0.02;
const FILAMENT_WEIGHT = 20;
// the most points looked back over for one corner (a long straight line
// becomes a few points, not a long check per step)
const MAX_RUN = 64;
// the most points kept between two takes (the page not reading)
const MAX_POINTS = 100000;

// how far q is off the line a..b (4D: x, y, z, weighted filament); every
// lockstep step runs this, so no arrays
function offLine(a, b, q) {
  const W = FILAMENT_WEIGHT;
  const dx = b[1] - a[1], dy = b[2] - a[2], dz = b[3] - a[3], de = (b[4] - a[4]) * W;
  const wx = q[1] - a[1], wy = q[2] - a[2], wz = q[3] - a[3], we = (q[4] - a[4]) * W;
  const dd = dx * dx + dy * dy + dz * dz + de * de;
  const t = dd > 0 ? Math.max(0, Math.min(1, (wx * dx + wy * dy + wz * dz + we * de) / dd)) : 0;
  return Math.hypot(wx - t * dx, wy - t * dy, wz - t * dz, we - t * de);
}

export class HeadPath {
  constructor() {
    /** @type {number[][]} the corners so far, [t s, x, y, z, filament mm] */
    this.points = [];
    this.anchor = null;
    this.run = [];
  }

  /** The head at `t` (s): x, y, z (mm), the filament pushed in so far (mm) */
  add(t, x, y, z, e) {
    const p = [t, x, y, z, e];
    if (!this.anchor) {
      this.anchor = p;
      this.points.push(p);
      return;
    }
    if (this.run.length) {
      const bent = this.run.length >= MAX_RUN || this.run.some((q) => offLine(this.anchor, p, q) > TOLERANCE_MM);
      if (bent) this._corner(this.run[this.run.length - 1]);
    }
    this.run.push(p);
  }

  _corner(p) {
    this.anchor = p;
    this.run = [];
    this.points.push(p);
    if (this.points.length > MAX_POINTS) this.points.splice(0, this.points.length - MAX_POINTS);
  }

  /** The corners since the last take, up to the head's latest point */
  take() {
    if (this.run.length) this._corner(this.run[this.run.length - 1]);
    return this.points.splice(0);
  }
}

// how much of the head's recent motion is kept (RecentMotion): points, a
// lockstep step each (2 ms of printer time): 12 s
const RECENT_POINTS = 6000;
// a step longer than this (mm) between two points is no move: the main
// board was reset (FIRMWARE_RESTART: its motors back at their power-on
// angles, the head where the world starts it). What came before is dropped
const JUMP_MM = 5;

/**
 * The head's last few seconds, every lockstep step, as the world saw it
 * (not thinned): for the page's motor model, which runs Kiln's motor
 * control on what a motor just did
 */
export class RecentMotion {
  constructor(size = RECENT_POINTS) {
    this.size = size;
    this.t = new Float64Array(size);
    this.x = new Float64Array(size);
    this.y = new Float64Array(size);
    this.n = 0;
    this.next = 0;
  }

  /** The head at `t` (s): x, y (mm) */
  add(t, x, y) {
    if (this.n) {
      const prev = (this.next + this.size - 1) % this.size;
      if (t <= this.t[prev]) return;
      if (Math.hypot(x - this.x[prev], y - this.y[prev]) > JUMP_MM) this.n = 0;
    }
    this.t[this.next] = t;
    this.x[this.next] = x;
    this.y[this.next] = y;
    this.next = (this.next + 1) % this.size;
    this.n = Math.min(this.n + 1, this.size);
  }

  /** The last `seconds` of it, oldest first: [t s, x, y] */
  last(seconds) {
    const out = [];
    if (!this.n) return out;
    const newest = this.t[(this.next + this.size - 1) % this.size];
    for (let k = 0; k < this.n; k++) {
      const i = (this.next + this.size - this.n + k) % this.size;
      if (this.t[i] >= newest - seconds) out.push([this.t[i], this.x[i], this.y[i]]);
    }
    return out;
  }
}

/** Where points ([t, ...values], oldest first) put the head at `t`: linear between them */
export function pointAt(points, t) {
  if (t <= points[0][0]) return points[0].slice(1);
  const n = points.length;
  if (t >= points[n - 1][0]) return points[n - 1].slice(1);
  let lo = 0, hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (points[mid][0] <= t) lo = mid; else hi = mid;
  }
  const a = points[lo], b = points[hi], f = (t - a[0]) / (b[0] - a[0]);
  return a.slice(1).map((v, i) => v + (b[i + 1] - v) * f);
}
