// A semi-rigid cable (or a filament tube in its sleeve) between two fixed
// fittings. The cables are only slightly rigid: they don't flop over, they
// bow (the owner, 12-20), so no physics: the cable is a smooth curve, a
// cubic Hermite (the 3-D cousin of a parabola) that leaves each fitting
// along the fitting's direction (angled upward out of the tool) and is as
// long as the cable. When the head comes closer the same length bows out
// more; when it goes away the curve straightens. At times it presses up
// against the lid (the owner): given a ceiling, it turns over under it and
// runs along it instead, still as long as the cable. Nothing is carried
// from frame to frame, so it follows the head at any speed.
//
// Pure TypeScript in the printer's frame (X, Y, Z up, mm): no three.js, so
// it can be tested on its own (tests/cable.test.ts).
//
// Copyright (C) 2026  Hunter Laux
// This file may be distributed under the terms of the GNU GPLv3 license.

export type Vec = [number, number, number];

export interface CableEnd {
  pos: Vec;
  // the direction the cable leaves this end, pointing along the cable
  // (away from the fitting); normalized here
  dir: Vec;
}

export interface CableShape {
  points: Vec[];
  // the ends are farther apart than the cable is long (more than a
  // straight line between them): drawn straight, longer than it is
  taut: boolean;
}

const unit = (a: Vec): Vec => {
  const l = Math.hypot(a[0], a[1], a[2]) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
};

// the curve at s (0..1) with both end tangents of length t
function at(a: Vec, da: Vec, b: Vec, db: Vec, t: number, s: number): Vec {
  const s2 = s * s, s3 = s2 * s;
  const h00 = 2 * s3 - 3 * s2 + 1, h10 = s3 - 2 * s2 + s, h01 = -2 * s3 + 3 * s2, h11 = s3 - s2;
  // db points away from b's fitting, so the curve arrives along -db
  return [0, 1, 2].map((k) => h00 * a[k] + h10 * t * da[k] + h01 * b[k] - h11 * t * db[k]) as Vec;
}

function arc(a: Vec, da: Vec, b: Vec, db: Vec, t: number, n: number): number {
  let s = 0, p = a;
  for (let i = 1; i <= n; i++) {
    const q = at(a, da, b, db, t, i / n);
    s += Math.hypot(q[0] - p[0], q[1] - p[1], q[2] - p[2]);
    p = q;
  }
  return s;
}

// The free cable's shape: `samples` points from end a to end b
function free(a: CableEnd, b: CableEnd, da: Vec, db: Vec, length: number, samples: number): CableShape {
  const n = 64; // arc length resolution
  const L = (t: number): number => arc(a.pos, da, b.pos, db, t, n);
  let lo = 0, hi = Math.max(1, length);
  const taut = L(0) >= length;
  if (!taut) {
    // the length grows with the tangents (for the shapes a cable takes):
    // widen until it is long enough, then bisect
    for (let i = 0; i < 20 && L(hi) < length; i++) hi *= 2;
    for (let i = 0; i < 40; i++) {
      const m = (lo + hi) / 2;
      if (L(m) < length) lo = m;
      else hi = m;
    }
  }
  const t = taut ? 0 : (lo + hi) / 2;
  // evenly along its length (so a free and a pressed shape line up point
  // for point when blended)
  const dense: Vec[] = [];
  const m = 4 * samples;
  for (let i = 0; i < m; i++) dense.push(at(a.pos, da, b.pos, db, t, i / (m - 1)));
  const points = resample(dense, samples);
  points[0] = [...a.pos];
  points[samples - 1] = [...b.pos];
  return { points, taut };
}

// a Hermite segment from p0 (tangent m0) to p1 (arriving along m1)
function herm(p0: Vec, m0: Vec, p1: Vec, m1: Vec, s: number): Vec {
  const s2 = s * s, s3 = s2 * s;
  const h00 = 2 * s3 - 3 * s2 + 1, h10 = s3 - 2 * s2 + s, h01 = -2 * s3 + 3 * s2, h11 = s3 - s2;
  return [0, 1, 2].map((k) => h00 * p0[k] + h10 * m0[k] + h01 * p1[k] + h11 * m1[k]) as Vec;
}

// The cable pressed against a ceiling at height H (the lid's glass): out of
// each fitting and over into the ceiling, then flat along it, on the
// vertical plane through the ends. Its corners reach (rise - e) toward each
// other: e = 0 turns over like a quarter circle, more spreads the loop out
// along the glass (beyond the ends if need be), which is where a stiff
// cable's slack goes when it is pushed up. e is bisected for the length;
// null when even the tightest pressed shape is too long
// (probe: only whether it fits, [] if so)
function pressed(a: CableEnd, b: CableEnd, da: Vec, db: Vec, H: number, length: number, probe = false): Vec[] | null {
  const rA = H - a.pos[2], rB = H - b.pos[2];
  if (rA <= 0 || rB <= 0) return null;
  let hx = b.pos[0] - a.pos[0], hy = b.pos[1] - a.pos[1];
  const D = Math.hypot(hx, hy);
  if (D > 1e-6) { hx /= D; hy /= D; }
  else {
    const l = Math.hypot(da[0], da[1]);
    [hx, hy] = l > 1e-6 ? [da[0] / l, da[1] / l] : [1, 0];
  }
  const h: Vec = [hx, hy, 0];
  const legN = 24;
  const shape = (e: number): Vec[] => {
    const ra = rA - e, rb = rB - e;
    const p1: Vec = [a.pos[0] + ra * hx, a.pos[1] + ra * hy, H];
    const p2: Vec = [b.pos[0] - rb * hx, b.pos[1] - rb * hy, H];
    const ka = Math.hypot(p1[0] - a.pos[0], p1[1] - a.pos[1], rA) * 1.1;
    const kb = Math.hypot(b.pos[0] - p2[0], b.pos[1] - p2[1], rB) * 1.1;
    const out: Vec[] = [];
    const sc = (v: Vec, k: number): Vec => [v[0] * k, v[1] * k, v[2] * k];
    for (let i = 0; i <= legN; i++) out.push(herm(a.pos, sc(da, ka), p1, sc(h, ka), i / legN));
    for (let i = 0; i <= legN; i++) out.push(herm(p2, sc(h, kb), b.pos, sc(db, -kb), i / legN));
    return out.map(([x, y, z]) => [x, y, Math.min(z, H)] as Vec);
  };
  const len = (e: number): number => polylineLength(shape(e));
  let lo = (rA + rB - D) / 2; // the corners meet: no flat run
  if (len(lo) > length) return null;
  if (probe) return [];
  let hi = lo + Math.max(10, length);
  for (let i = 0; i < 20 && len(hi) < length; i++) hi = lo + (hi - lo) * 2;
  for (let i = 0; i < 40; i++) {
    const m = (lo + hi) / 2;
    if (len(m) < length) lo = m;
    else hi = m;
  }
  return shape((lo + hi) / 2);
}

// `n` points evenly along a polyline
function resample(pts: readonly Vec[], n: number): Vec[] {
  const cum = [0];
  for (let i = 1; i < pts.length; i++) {
    const p = pts[i - 1], q = pts[i];
    cum.push(cum[i - 1] + Math.hypot(q[0] - p[0], q[1] - p[1], q[2] - p[2]));
  }
  const total = cum[cum.length - 1], out: Vec[] = [];
  let j = 0;
  for (let i = 0; i < n; i++) {
    const s = (total * i) / (n - 1);
    while (j < pts.length - 2 && cum[j + 1] < s) j++;
    const f = cum[j + 1] > cum[j] ? Math.min(1, (s - cum[j]) / (cum[j + 1] - cum[j])) : 0;
    out.push([0, 1, 2].map((k) => pts[j][k] + (pts[j + 1][k] - pts[j][k]) * f) as Vec);
  }
  return out;
}

const BLEND = 30; // mm of overshoot over which the free shape gives way to the pressed one

// The cable's shape: `samples` points from end a to end b. With a ceiling
// (the lid's glass, less the cable's radius) it presses up against it
// instead of passing through: the free curve where it stays under, the
// pressed shape (above) once the free one would rise BLEND past it, a blend
// in between so it does not jump as it starts to touch
export function cableCurve(a: CableEnd, b: CableEnd, length: number, samples = 32, ceiling = Infinity): CableShape {
  const da = unit(a.dir), db = unit(b.dir);
  const f = free(a, b, da, db, length, samples);
  if (f.taut || !Number.isFinite(ceiling)) return f;
  const over = Math.max(...f.points.map((p) => p[2])) - ceiling;
  if (over <= 0) return f;
  const top = ceiling + over;
  const fp = f.points;
  const p = pressed(a, b, da, db, ceiling, length);
  if (!p) return { points: fp.map(([x, y, z]) => [x, y, Math.min(z, ceiling)] as Vec), taut: false };
  // the highest lid the pressed shape fits under at this length (its
  // tightest form grows as the lid rises): the blend starts there, so the
  // shape does not jump as pressing first becomes possible
  let hlo = ceiling, hhi = top;
  for (let i = 0; i < 24; i++) {
    const m = (hlo + hhi) / 2;
    if (pressed(a, b, da, db, m, length, true) === null) hhi = m;
    else hlo = m;
  }
  const pp = resample(p, samples);
  const w = Math.min(1, Math.max(0, (hlo - ceiling) / BLEND));
  const points = fp.map((q, i) => [0, 1, 2].map((k) => q[k] + (pp[i][k] - q[k]) * w) as Vec).map(([x, y, z]) => [x, y, Math.min(z, ceiling)] as Vec);
  points[0] = [...a.pos];
  points[samples - 1] = [...b.pos];
  return { points, taut: false };
}

export function polylineLength(points: readonly Vec[]): number {
  let s = 0;
  for (let i = 1; i < points.length; i++) {
    const p = points[i - 1], q = points[i];
    s += Math.hypot(q[0] - p[0], q[1] - p[1], q[2] - p[2]);
  }
  return s;
}
