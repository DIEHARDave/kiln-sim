// The FLSun deltas: the V400's geometry, the page's profiles against the
// klippy configs they run, and what EmulatedDelta makes of the board.
//
// This file may be distributed under the terms of the GNU GPLv3 license.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EmulatedDelta } from '../src/emu/emudelta';
import { loadFirmware } from '../src/emu/firmware';
import { carriages, effector } from '../src/sim/delta';
import { FLSUN_DELTAS, FLSUN_V400 } from '../src/sim/profiles';
import t1Config from '../py/config/t1-stage-b.cfg?raw';
import v400Config from '../py/config/v400-stage-b.cfg?raw';

const CONFIGS: Record<string, string> = {
  '/config/t1-stage-b.cfg': t1Config,
  '/config/v400-stage-b.cfg': v400Config,
};

/** A klippy config's options, by section */
function readConfig(path: string): Record<string, Record<string, string>> {
  const out: Record<string, Record<string, string>> = {};
  let section = '';
  for (const line of CONFIGS[path].split('\n')) {
    const s = /^\[(.+)\]/.exec(line);
    if (s) out[(section = s[1])] = {};
    const o = /^(\w+)\s*[:=]\s*(.+)$/.exec(line);
    if (o && section) out[section][o[1].toLowerCase()] = o[2].trim();
  }
  return out;
}

describe('the V400', () => {
  const g = FLSUN_V400.delta!;

  it('homes to Z417 with the carriages at the top', () => {
    const top = g.endstopZ + Math.sqrt(g.arm ** 2 - g.radius ** 2);
    for (const v of carriages(g, [0, 0, 417])) expect(v).toBeCloseTo(top, 6);
  });

  it('goes there and back across the bed', () => {
    for (const q of [[0, 0, 0.2], [60, 40, 5], [-100, -80, 20], [0, 152, 1], [-130, 70, 200]]) {
      const p = effector(g, carriages(g, q))!;
      for (let i = 0; i < 3; i++) expect(p[i]).toBeCloseTo(q[i], 6);
    }
  });
});

describe.each(FLSUN_DELTAS)('$name: the profile and its klippy config', (p) => {
  const c = readConfig(p.board!.config);

  it('has the same limits', () => {
    expect(Number(c.printer.max_velocity)).toBe(p.limits.maxVelocity);
    expect(Number(c.printer.max_accel)).toBe(p.limits.maxAccel);
    expect(Number(c.printer.max_z_velocity)).toBe(p.limits.maxZVelocity);
    expect(Number(c.printer.square_corner_velocity)).toBe(p.limits.squareCornerVelocity);
  });

  it('has the same geometry', () => {
    const g = p.delta!;
    expect(Number(c.printer.delta_radius)).toBe(g.radius);
    expect(Number(c.printer.print_radius)).toBe(g.printRadius);
    ['a', 'b', 'c'].forEach((t, i) => {
      const s = c[`stepper_${t}`];
      expect(Number(s.angle)).toBe(g.angles[i]);
      expect(Number(s.arm_length)).toBe(g.arm);
      expect(Number(s.position_endstop)).toBe(g.endstopZ);
      expect(Number(s.rotation_distance)).toBe(p.rotationDistance.ab);
      expect(Number(s.microsteps)).toBe(p.microsteps);
    });
  });

  it('has the same heaters', () => {
    for (const [s, h] of [[c.extruder, p.extruder], [c.heater_bed, p.bed]] as const) {
      expect(Number(s.max_temp)).toBe(h.maxTemp);
      expect([s.pid_kp, s.pid_ki, s.pid_kd].map(Number)).toEqual([h.pid.kp, h.pid.ki, h.pid.kd]);
    }
  });
});

describe('EmulatedDelta', () => {
  /** A board with the nozzle at a place and so much filament pushed */
  const board = (at: number[], e: number, t: number) => ({
    motorAngles: () => [...carriages(FLSUN_V400.delta!, at), e],
    parkTime: () => t * 1e9,
    readEvents: () => [],
  });

  it('finds the nozzle, lays lines where filament goes in, and clears the bed', () => {
    const d = new EmulatedDelta(FLSUN_V400);
    d.poll(board([0, 0, 10], 0, 1));
    expect(d.livePosition()[2]).toBeCloseTo(10, 6);
    d.poll(board([20, 0, 10], 0, 2)); // a travel move
    expect(d.deposits).toHaveLength(0);
    d.poll(board([20, 30, 10], 2, 3));
    expect(d.deposits).toHaveLength(1);
    expect(d.deposits[0].from[0]).toBeCloseTo(20, 6);
    expect(d.deposits[0].to[1]).toBeCloseTo(30, 6);
    expect(d.liveVelocity().v).toBeCloseTo(30, 6);
    d.clearBed();
    expect(d.deposits).toHaveLength(0);
  });

  it('waits for the board to publish', () => {
    const d = new EmulatedDelta(FLSUN_V400);
    d.poll({ motorAngles: () => [0, 0, 0, 0], parkTime: () => 5e9, readEvents: () => [] });
    expect(d.time).toBe(0);
  });
});

describe('loadFirmware', () => {
  afterEach(() => vi.unstubAllGlobals());
  const answer = (body: BodyInit, type: string, status = 200) =>
    vi.stubGlobal('fetch', async () => new Response(body, { status, headers: { 'content-type': type } }));

  it('gives the image', async () => {
    answer(new Uint8Array([1, 2, 3]), 'application/octet-stream');
    expect([...(await loadFirmware('/fw/x.bin'))]).toEqual([1, 2, 3]);
  });

  it('names a missing image, also when the server answers with the page', async () => {
    answer('<!doctype html>', 'text/html');
    await expect(loadFirmware('/fw/x.bin')).rejects.toThrow('public/fw/x.bin');
    answer('', 'text/plain', 404);
    await expect(loadFirmware('/fw/x.bin')).rejects.toThrow('public/fw/x.bin');
  });
});
