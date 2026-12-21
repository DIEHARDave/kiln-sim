// The deposits the page draws from the world's head path (src/emu/headpath.js,
// EmulatedPrinter.ingestPath): they follow the head at any speed, as the
// world steps it (every 2 ms of printer time), however seldom the page is
// told.
//
// Copyright (C) 2026  Hunter Laux
// This file may be distributed under the terms of the GNU GPLv3 license.
import { describe, expect, it } from 'vitest';
import { HeadPath, RecentMotion, pointAt } from '../src/emu/headpath.js';
import { EmulatedPrinter } from '../src/emu/emuprinter';
import { PROFILES } from '../src/sim/profiles';

const STEP_S = 0.002; // the lockstep quantum (klippyhost.js)
const E_PER_MM = 0.033; // filament per mm of line

// The head along `legs` at `speed` mm/s, a point per step: [x, y, extrude?]
function* drive(legs: [number, number, boolean][], speed: number, from: [number, number]) {
  let [x, y] = from, e = 0, t = 0;
  for (const [tx, ty, extrude] of legs) {
    const len = Math.hypot(tx - x, ty - y);
    const n = Math.max(1, Math.ceil(len / (speed * STEP_S)));
    const [x0, y0] = [x, y];
    for (let i = 1; i <= n; i++) {
      t += len / speed / n;
      x = x0 + ((tx - x0) * i) / n;
      y = y0 + ((ty - y0) * i) / n;
      if (extrude) e += (len / n) * E_PER_MM;
      yield [t, x, y, 0.2, e] as const;
    }
  }
}

// a travel along the square's first side, then the square (20 mm)
const SQUARE: [number, number, boolean][] = [
  [100, 100, false], [120, 100, true], [120, 120, true], [100, 120, true], [100, 100, true],
];
const onSquare = (x: number, y: number) =>
  Math.min(Math.abs(x - 100), Math.abs(x - 120), Math.abs(y - 100), Math.abs(y - 120));

function printSquare(speed: number, takeEvery: number) {
  const path = new HeadPath(), emu = new EmulatedPrinter(PROFILES[0]);
  let i = 0;
  for (const p of drive(SQUARE, speed, [80, 100])) {
    path.add(...p);
    if (++i % takeEvery === 0) emu.ingestPath(path.take());
  }
  emu.ingestPath(path.take());
  return emu;
}

describe('head path deposits', () => {
  for (const speed of [50, 300, 600]) {
    it(`a 20 mm square at ${speed} mm/s, the page told every 500 steps (1 s), has its corners`, () => {
      const emu = printSquare(speed, 500);
      const ds = emu.deposits;
      expect(ds.length).toBeGreaterThanOrEqual(4);
      // every deposit's ends on the square, no chords across it
      for (const d of ds) {
        expect(onSquare(d.from[0], d.from[1])).toBeLessThan(0.03);
        expect(onSquare(d.to[0], d.to[1])).toBeLessThan(0.03);
        const mid = [(d.from[0] + d.to[0]) / 2, (d.from[1] + d.to[1]) / 2];
        expect(onSquare(mid[0], mid[1])).toBeLessThan(0.03);
      }
      // the line is the square's length, nothing laid on the travel
      const len = ds.reduce((s, d) => s + Math.hypot(d.to[0] - d.from[0], d.to[1] - d.from[1]), 0);
      expect(len).toBeCloseTo(80, 0);
      expect(Math.min(...ds.map((d) => Math.min(d.from[0], d.to[0])))).toBeGreaterThan(99.97);
    });
  }

  it('keeps a straight line as a point per 64 steps at most', () => {
    const path = new HeadPath();
    for (const p of drive([[300, 100, true]], 100, [0, 100])) path.add(...p); // 1500 steps
    expect(path.take().length).toBeLessThanOrEqual(1500 / 64 + 2);
  });

  it('keeps the last seconds of motion, oldest first, past its size', () => {
    const r = new RecentMotion(100);
    for (let i = 0; i < 250; i++) r.add(i * 0.002, i, -i);
    r.add(0.1, 999, 999); // not after the newest: ignored
    const all = r.last(10);
    expect(all.length).toBe(100);
    expect(all[0]).toEqual([150 * 0.002, 150, -150]);
    expect(all[99]).toEqual([249 * 0.002, 249, -249]);
    const tail = r.last(0.019);
    expect(tail.map((p) => p[1])).toEqual([240, 241, 242, 243, 244, 245, 246, 247, 248, 249]);
    expect(new RecentMotion().last(1)).toEqual([]);
  });

  it('drops what came before a jump (a main board reset)', () => {
    const r = new RecentMotion();
    for (let i = 0; i < 100; i++) r.add(i * 0.002, 40 + i * 1.2, 200); // 600 mm/s: kept
    expect(r.last(10).length).toBe(100);
    r.add(0.2, 155, 130); // back where the world starts the head
    r.add(0.202, 155, 130);
    expect(r.last(10)).toEqual([[0.2, 155, 130], [0.202, 155, 130]]);
  });

  it('puts the head between points, linearly, and holds it past the ends', () => {
    const pts = [[0, 0, 0], [1, 10, 20], [3, 10, 0]];
    expect(pointAt(pts, 0.5)).toEqual([5, 10]);
    expect(pointAt(pts, 2)).toEqual([10, 10]);
    expect(pointAt(pts, -1)).toEqual([0, 0]);
    expect(pointAt(pts, 9)).toEqual([10, 0]);
  });
});

describe('clearing the bed', () => {
  it('takes the lines off and lays new ones after', () => {
    const path = new HeadPath(), emu = new EmulatedPrinter(PROFILES[0]);
    for (const p of drive(SQUARE, 100, [80, 100])) path.add(...p);
    emu.ingestPath(path.take());
    expect(emu.deposits.length).toBeGreaterThan(0);
    emu.clearBed();
    expect(emu.deposits).toEqual([]);
    for (const p of drive([[100, 140, true]], 100, [100, 100])) path.add(p[0] + 10, p[1], p[2], p[3], p[4] + 5);
    emu.ingestPath(path.take());
    expect(emu.deposits.length).toBeGreaterThan(0);
  });
});
