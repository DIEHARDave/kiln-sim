// The Creator 5's bodies (src/emu/c5docks.js) against what is known: where
// stock and Kiln OS move the carriage without trouble, where it hits, the
// bed in Z, and that Kiln OS's [creator5_dock_zone] covers every hit.
// docs/c5-docks.md has the sources.
//
// Copyright (C) 2026  Hunter Laux
// This file may be distributed under the terms of the GNU GPLv3 license.
import { describe, expect, it } from 'vitest';
import { DIM, DOCKS, KILN_KEEP_OUT, TOOL_FRONT, bedCollision, collision, onSheet, pathCollision } from '../src/emu/c5docks.js';

type Box = readonly number[];
const inBox = ([x0, y0, x1, y1]: Box, x: number, y: number) => x > x0 && x < x1 && y > y0 && y < y1;
const inZone = (boxes: readonly Box[], x: number, y: number) => boxes.some((b) => inBox(b, x, y));

// Positions over the whole X/Y travel (Kiln OS creator5.cfg: X 0-310,
// Y -5-260)
function* grid(step = 0.5): Generator<[number, number]> {
  for (let x = 0; x <= 310; x += step) for (let y = -5; y <= 260; y += step) yield [x, y];
}
const holding = [-1, 0, 1, 2, 3];

describe('known clear', () => {
  it('the lane in front of the docks (X 250) and the plate, any tool', () => {
    for (const held of holding) {
      for (let y = -5; y <= 260; y += 0.5) expect(collision(250, y, { held })).toBeNull();
      for (const [x, y] of [[0, 0], [250, 250], [125, 130], [256, 130]]) expect(collision(x, y, { held })).toBeNull();
    }
  });

  it("Kiln's purge spot, X 274, Y 250-255, with any tool (the others docked)", () => {
    for (const held of [0, 1, 2]) for (let y = 250; y <= 255; y += 0.25) expect(collision(274, y, { held })).toBeNull();
  });

  it("stock's purge samples, X 273-275, Y 246-255, T0 held (the fit's tightest point: about 0.85 mm at Y 246)", () => {
    for (let x = 273; x <= 275; x += 0.25) for (let y = 246; y <= 255; y += 0.25) expect(collision(x, y, { held: 0 })).toBeNull();
    expect(collision(274, 245, { held: 0 })).toMatch(/docked T3/);
  });

  it("stock's (and Kiln's) tool change: in along X at the dock's Y, out with the tool", () => {
    DOCKS.forEach(([dx, dy], i) => {
      expect(pathCollision([250, dy], [dx, dy])).toBeNull(); // empty, to pick it up
      expect(pathCollision([dx, dy], [250, dy], { held: i })).toBeNull(); // out with it
      expect(pathCollision([250, dy], [dx, dy], { held: i })).toBeNull(); // back into its empty dock
    });
  });

  it('a held tool past the lane only in line with an empty dock', () => {
    const [, y1] = DOCKS[1];
    expect(collision(280, y1, { held: 1 })).toBeNull();
    expect(collision(280, y1, { held: 2 })).toMatch(/T2 on the carriage hits the docked T1/);
  });
});

describe('known collisions', () => {
  it('a held tool past X 256 beside a dock (OpenCreator: past X 256 a moving head clips a docked tool)', () => {
    expect(collision(256, DOCKS[2][1] + 30, { held: 0 })).toBeNull();
    expect(collision(256.5, DOCKS[2][1] + 30, { held: 0 })).toMatch(/docked T2/);
  });

  it("in front of T0, where Kiln's old keep_out (Y 30 up) let a move through", () => {
    expect(collision(260, 20, { held: 1 })).toMatch(/docked T0/);
    expect(pathCollision([250, 20], [260, 20], { held: 1 })?.what).toMatch(/docked T0/);
  });

  it("the wall's steps and the pins out of line with a dock", () => {
    expect(collision(277, 255, { held: 0 })).toMatch(/back step/);
    expect(collision(300, 10)).toMatch(/front step/);
    expect(collision(285, 130, { docked: [false, false, false, false] })).toMatch(/pin/);
  });

  it("past a dock's back", () => {
    expect(collision(300, DOCKS[1][1])).toMatch(/past dock 1's back/);
  });

  it('a diagonal across the docks', () => {
    expect(pathCollision([250, 10], [262, 250], { held: 0 })).not.toBeNull();
  });
});

describe('the bed in Z', () => {
  it('the empty carriage: the probe pin meets the sheet at Z 0', () => {
    expect(bedCollision(130, 130, 0)).toBeNull();
    expect(bedCollision(130, 130, -0.1)).toMatch(/probe pin into the bed/);
  });

  it('a held tool: its nozzle (drop below the pin) meets the sheet at Z = drop', () => {
    expect(bedCollision(130, 130, DIM.drop, { held: 0 })).toBeNull();
    expect(bedCollision(130, 130, DIM.drop - 0.1, { held: 0 })).toMatch(/T0's nozzle into the bed/);
  });

  it('the handle (front) and the guide (back) stick out past Y -4 and 254 and count as sheet', () => {
    const lo = DIM.drop - 0.1;
    expect(bedCollision(125, -5, lo, { held: 0 })).toMatch(/into the bed/); // over the handle at Y's minimum
    expect(bedCollision(125, 260, lo, { held: 0 })).toMatch(/into the bed/); // over the guide at Y's maximum
    expect(bedCollision(20, -5, lo, { held: 0 })).toBeNull(); // beside the handle
    expect(bedCollision(30, 260, lo, { held: 0 })).toBeNull(); // beside the guide
    // the 45-degree ends: 5 mm out the tab is 5 mm shorter at each end
    expect(onSheet(DIM.handle.x[0] + 4.9, -DIM.sheetEdge - 5)).toBe(false);
    expect(onSheet(DIM.handle.x[0] + 5.1, -DIM.sheetEdge - 5)).toBe(true);
    expect(onSheet(125, -DIM.sheetEdge - DIM.handle.out - 0.1)).toBe(false);
  });

  it('the locating blocks stand higher than the sheet; beyond the carrier (the docks) nothing', () => {
    const b = DIM.blocks[0];
    expect(bedCollision(260, 25, DIM.drop + b.h - 0.1, { held: 0 })).toMatch(/locating block/);
    expect(bedCollision(260, 25, DIM.drop + b.h, { held: 0 })).toBeNull();
    expect(bedCollision(260, 60, DIM.drop, { held: 0 })).toBeNull(); // the strip away from the block
    expect(bedCollision(260, 125, DIM.drop, { held: 0 })).toBeNull();
    // a docked tool's nozzle hangs past the carrier: the bed cannot reach it
    for (const [dx] of DOCKS) expect(dx).toBeGreaterThan(DIM.carrierX);
    expect(bedCollision(DOCKS[1][0], DOCKS[1][1], 0, { held: 1 })).toBeNull();
  });
});

describe("Kiln OS's [creator5_dock_zone]", () => {
  it('covers every collision (empty carriage and each tool held)', () => {
    const outside: string[] = [];
    for (const held of holding)
      for (const [x, y] of grid())
        if (collision(x, y, { held }) && !inZone(KILN_KEEP_OUT, x, y)) outside.push(`${x},${y} (held ${held})`);
    expect(outside.slice(0, 5)).toEqual([]);
  });

  it('one box (X 256 up, Y to 250) leaves the back corner past the purge spot outside', () => {
    const missed: number[][] = [];
    for (const [x, y] of grid(1)) if (collision(x, y, { held: 0 }) && !inBox(KILN_KEEP_OUT[0], x, y)) missed.push([x, y]);
    expect(missed.length).toBeGreaterThan(0);
    for (const [x, y] of missed) expect(x > 276 && y >= 250).toBe(true);
  });

  it('the old keep_out (Y 30 up) left collisions outside it', () => {
    let found = false;
    for (const [x, y] of grid(1)) if (collision(x, y, { held: 1 }) && !inBox([256, 30, 400, 250], x, y)) { found = true; break; }
    expect(found).toBe(true);
  });

  it('leaves the lane and the purge spot outside it (its edges)', () => {
    expect(inZone(KILN_KEEP_OUT, 250, 130)).toBe(false);
    for (let y = 250; y <= 255; y += 0.5) expect(inZone(KILN_KEEP_OUT, 274, y)).toBe(false);
  });

  it("a held tool's front is TOOL_FRONT past the nozzle", () => {
    expect(TOOL_FRONT).toBeCloseTo(22.9);
  });
});
