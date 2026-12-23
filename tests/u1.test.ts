import { describe, expect, it } from 'vitest';
import { SimPrinter } from '../src/sim/printer';
import { PROFILES } from '../src/sim/profiles';
import { SimMoonraker } from '../src/sim/moonraker';

const u1 = PROFILES.find((p) => p.id === 'u1')!;

function run(p: SimPrinter, seconds: number, dt = 0.05) {
  for (let t = 0; t < seconds; t += dt) p.tick(dt);
}

describe('Snapmaker U1 tool changer', () => {
  it('refuses a tool change before X and Y are homed', () => {
    const p = new SimPrinter(u1);
    p.runScript('T1');
    run(p, 1);
    expect(p.activeTool).toBe(0);
    expect(p.console.some((l) => l.type === 'error' && /home X and Y first/.test(l.message))).toBe(true);
  });

  it('parks the held tool, picks the new one from its dock and goes back', () => {
    const p = new SimPrinter(u1);
    p.runScript('G28');
    run(p, 40);
    p.runScript('G1 X100 Y100 F6000');
    run(p, 5);
    p.runScript('T2');
    // on the way: the head passes T0's dock (35, 332.2) and T2's (170.2, 332.2)
    const seen = new Set<string>();
    for (let t = 0; t < 30; t += 0.05) {
      p.tick(0.05);
      const pos = p.livePosition();
      for (const [i, d] of u1.toolChanger!.docks.entries())
        if (Math.abs(pos[0] - d[0]) < 0.5 && Math.abs(pos[1] - d[1]) < 0.5) seen.add(`dock${i}:T${p.activeTool}`);
    }
    expect(seen.has('dock0:T0') || seen.has('dock0:T-1')).toBe(true);
    expect([...seen].some((s) => s.startsWith('dock2:'))).toBe(true);
    expect(seen.has('dock1:T-1')).toBe(false);
    expect(p.activeTool).toBe(2);
    const pos = p.livePosition();
    expect(pos[0]).toBeCloseTo(100, 3);
    expect(pos[1]).toBeCloseTo(100, 3);
  });

  it('has a hotend a tool, under Klipper names', () => {
    const p = new SimPrinter(u1);
    expect(p.tools.length).toBe(4);
    p.runScript('M104 T3 S200\nSET_HEATER_TEMPERATURE HEATER=extruder1 TARGET=150');
    run(p, 1);
    expect(p.tools[3].target).toBe(200);
    expect(p.tools[1].target).toBe(150);
    expect(p.tools[0].target).toBe(0);
    const s = new SimMoonraker(p).status();
    expect(s.extruder3.target).toBe(200);
    expect(s.extruder1.target).toBe(150);
    expect(s.toolhead.extruder).toBe('extruder');
  });
});
