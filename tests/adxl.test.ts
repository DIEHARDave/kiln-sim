import { afterEach, describe, expect, it, vi } from 'vitest';
import { chipOn } from '../src/emu/adxlfeed';
import { loadPeripherals, peripheralsConfig } from '../src/peripherals';

afterEach(() => { vi.unstubAllGlobals(); });

describe('the V400\'s accelerometer board', () => {
  it('is Kiln OS\'s to set up when it is emulated, and the page\'s when it is not', () => {
    vi.stubGlobal('localStorage', { getItem: () => JSON.stringify({ adxl: true }), setItem: () => {} });
    const s = loadPeripherals('flsunv400');
    expect(s.adxlPlugged).toBe(true);
    expect(peripheralsConfig(s, 'flsunv400')).toContain('[mcu adxl345Mcu]');
    expect(peripheralsConfig(s, 'flsunv400', true)).not.toContain('adxl345');
  });

  it('gets an axis when it changes, and again when the board had no room for it', () => {
    const got: number[][] = [];
    let room = true;
    const chip = chipOn({ setValue: (u, i, v) => { if (room) got.push([u, i, v]); return room; } });
    chip.setAccel(0, 0, 256); // the board's own start
    expect(got).toEqual([]);
    chip.setAccel(5, 0, 256);
    chip.setAccel(5, 0, 256);
    expect(got).toEqual([[0, 0, 5]]);
    room = false;
    chip.setAccel(5, -3, 256);
    room = true;
    chip.setAccel(5, -3, 256);
    expect(got).toEqual([[0, 0, 5], [0, 1, -3]]);
  });
});
