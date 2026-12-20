// The semi-rigid cable's shape (src/view/cable.ts): as long as the cable,
// leaving each fitting along its direction (the upward exit), bowing more
// as the ends come closer, continuous as the head moves, straight when
// pulled taut.
//
// Copyright (C) 2026  Hunter Laux
// This file may be distributed under the terms of the GNU GPLv3 license.
import { describe, expect, it } from 'vitest';
import { cableCurve, polylineLength, type CableEnd, type Vec } from '../src/view/cable';

const UP: Vec = [0.5, 0, 0.85]; // leaves the tool upward, toward +X
const end = (pos: Vec, dir: Vec): CableEnd => ({ pos, dir });
const port = end([320, 150, 380], [0, 0, -1]); // a fitting overhead, the cable hanging out of it
const angleUp = (a: Vec, b: Vec): number => Math.atan2(b[2] - a[2], Math.hypot(b[0] - a[0], b[1] - a[1]));
const dist = (a: Vec, b: Vec): number => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

describe('cable curve', () => {
  it('is as long as the cable (within 1%) wherever the head is', () => {
    for (let x = -20; x <= 300; x += 20) {
      for (const y of [0, 130, 260]) {
        const c = cableCurve(end([x, y, 100], UP), port, 520, 96);
        expect(c.taut).toBe(false);
        expect(Math.abs(polylineLength(c.points) - 520) / 520).toBeLessThan(0.01);
      }
    }
  });

  it('starts and ends at the fittings, along their directions', () => {
    const c = cableCurve(end([100, 100, 100], UP), port, 520, 400);
    const p = c.points;
    expect(p[0]).toEqual([100, 100, 100]);
    expect(dist(p[p.length - 1], port.pos)).toBeLessThan(1e-9);
    expect(angleUp(p[0], p[1])).toBeCloseTo(Math.atan2(0.85, 0.5), 2);
    expect(angleUp(p[p.length - 1], p[p.length - 2])).toBeCloseTo(-Math.PI / 2, 2);
  });

  it('bows out further as the head comes closer to the fitting', () => {
    // the farthest any point gets from the straight line between the ends
    const bow = (x: number): number => {
      const a = end([x, 150, 100], UP);
      const c = cableCurve(a, port, 520, 96);
      const u = port.pos.map((v, k) => v - a.pos[k]) as Vec;
      const L = Math.hypot(...u);
      return Math.max(...c.points.map((p) => {
        const w = p.map((v, k) => v - a.pos[k]) as Vec;
        const t = (w[0] * u[0] + w[1] * u[1] + w[2] * u[2]) / L;
        return Math.sqrt(Math.max(0, w[0] ** 2 + w[1] ** 2 + w[2] ** 2 - t * t));
      }));
    };
    expect(bow(280)).toBeGreaterThan(bow(0));
  });

  it('moves smoothly with the head: a 1 mm move moves no point more than a few mm', () => {
    let prev = cableCurve(end([0, 130, 100], UP), port, 520, 64).points;
    for (let x = 1; x <= 300; x++) {
      const cur = cableCurve(end([x, 130, 100], UP), port, 520, 64).points;
      const worst = Math.max(...cur.map((p, i) => dist(p, prev[i])));
      expect(worst).toBeLessThan(5);
      prev = cur;
    }
  });

  it('is drawn straight when the ends are farther apart than the cable is long', () => {
    const c = cableCurve(end([0, 0, 0], UP), end([600, 0, 0], [-1, 0, 0]), 520);
    expect(c.taut).toBe(true);
    expect(polylineLength(c.points)).toBeCloseTo(600, 6);
  });

  describe('against the lid', () => {
    // a docked loop's ends, its free shape rising well past a low lid
    const tool = end([300, 100, 491], [0, 0.55, 1]);
    const rail = end([335, 92, 589], [0, -0.55, 1]);
    const H = 660;

    it('never passes the lid, and keeps its length (within 3%) pressed against it', () => {
      const free = cableCurve(tool, rail, 420, 96);
      expect(Math.max(...free.points.map((p) => p[2]))).toBeGreaterThan(H + 40);
      const c = cableCurve(tool, rail, 420, 96, H);
      for (const p of c.points) expect(p[2]).toBeLessThanOrEqual(H + 1e-9);
      expect(Math.abs(polylineLength(c.points) - 420) / 420).toBeLessThan(0.03);
    });

    it('runs flat along the lid where it presses', () => {
      const c = cableCurve(tool, rail, 420, 96, H);
      expect(c.points.filter((p) => p[2] > H - 0.5).length).toBeGreaterThan(5);
    });

    it('does not jump as it starts to touch: lowering the lid a mm at a time', () => {
      let prev = cableCurve(tool, rail, 420, 64, 900).points;
      for (let h = 899; h >= 650; h--) {
        const cur = cableCurve(tool, rail, 420, 64, h).points;
        expect(Math.max(...cur.map((p, i) => dist(p, prev[i])))).toBeLessThan(8);
        prev = cur;
      }
    });

    it('leaves the free shape alone when it stays under the lid', () => {
      expect(cableCurve(tool, rail, 420, 64, 2000).points).toEqual(cableCurve(tool, rail, 420, 64).points);
    });
  });
});
