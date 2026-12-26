import { describe, expect, it } from 'vitest';
import { EmulatedM1d, type M1dPath, type M1dSample } from '../src/emu/m1dfollow';
import { SOVOL_M1D } from '../src/sim/profiles';
import { M1dModel, M1D_DOCKS } from '../src/view/m1d';

const state = (head: number | null): M1dPath['state'] => ({
  head, docked: [1, 2, 3, 4, 5, 6].map((n) => n !== head), lanes: [31, null, 31, 31, 31, 31], spool0: true });
const at = (t: number, x: number, x1: number, y: number, e0 = 0, e1 = 0): M1dSample => [t, x, x1, y, 0.2, -2.6, e0, e1];
const follow = () => new EmulatedM1d(SOVOL_M1D, '/');

describe('Sovol M1D on the page', () => {
  it('lays each head\'s lines with its own tool', () => {
    const d = follow();
    d.take({ n: 1, time: 10, path: [at(1, 100, 300, 100)], state: state(3) });
    d.advance(0.016);
    d.take({ n: 5, time: 12, state: state(3), path: [
      at(10.1, 110, 300, 100, 1), at(10.2, 120, 300, 100, 2),          // T0 prints
      at(10.3, 120, 290, 100, 2), at(10.4, 120, 280, 100, 2, 1)] });   // T3: a move, then a line
    for (let i = 0; i < 300; i++) d.advance(0.016);
    expect(d.deposits.map((l) => l.tool)).toEqual([0, 0, 3]);
    expect(d.deposits[2].from.slice(0, 2)).toEqual([290, 100]);
    expect(d.deposits[2].to.slice(0, 2)).toEqual([280, 100]);
  });

  it('lays a straight run as one line, and a corner as two', () => {
    const d = follow();
    d.take({ n: 1, time: 10, path: [at(1, 100, 300, 100)], state: state(1) });
    d.advance(0.016);
    const path: M1dSample[] = [];
    for (let i = 1; i <= 20; i++) path.push(at(10 + i * 0.004, 100 + Math.min(i, 10) * 0.4, 300, 100 + Math.max(0, i - 10) * 0.4, i * 0.02));
    d.take({ n: 21, time: 12, state: state(1), path });
    for (let i = 0; i < 300; i++) d.advance(0.016);
    expect(d.deposits.map((l) => [...l.from.slice(0, 2), ...l.to.slice(0, 2)].map((v) => +v.toFixed(1))))
      .toEqual([[100, 100, 104, 100], [104, 100, 104, 104]]);
  });

  it('starts over when the printer does', () => {
    const d = follow();
    d.take({ n: 900, time: 500, path: [at(499, 100, 300, 100)], state: state(1) });
    d.advance(0.016);
    d.take({ n: 1, time: 3, path: [at(2, 50, 368, 0)], state: state(null) });
    d.advance(0.016);
    expect(d.time).toBeLessThan(3.1);
    expect(d.m1d?.x).toBe(50);
    expect(d.m1d?.head).toBeNull();
    expect(d.deposits.length).toBe(0);
  });

  it('shows the held nozzle on the right head and its dock empty', () => {
    const m = new M1dModel(SOVOL_M1D);
    const d = follow();
    d.take({ n: 1, time: 10, path: [at(1, 100, 300, 120)], state: state(2) });
    d.advance(0.016);
    m.update([], 0, d);
    const parts = m as unknown as { docked: { visible: boolean; position: { x: number } }[]; held: { visible: boolean }[];
      spools: { visible: boolean }[]; right: { position: { x: number; z: number } } };
    expect(parts.held.map((g) => g.visible)).toEqual([false, true, false, false, false, false]);
    expect(parts.docked.map((g) => g.visible)).toEqual([true, false, true, true, true, true]);
    expect(parts.docked.map((g) => g.position.x)).toEqual(M1D_DOCKS.x);
    expect(parts.spools[2].visible).toBe(false);       // T2's lane is empty
    expect([parts.right.position.x, parts.right.position.z]).toEqual([300, -120]);
  });
});
