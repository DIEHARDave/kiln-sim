import { afterEach, describe, expect, it, vi } from 'vitest';
import { addBleScale, renphoFrame, SETTLE } from '../src/emu/blescale.js';
import { bleSetup, loadPeripherals, peripheralsConfig } from '../src/peripherals';

const hex = (b: number[]) => b.map((x) => x.toString(16).padStart(2, '0')).join('').toUpperCase();

describe('the Bluetooth scale (a Renpho ES-SNG01)', () => {
  it('sends Renpho frames as LaneTag decodes them', () => {
    // frames from ha-renpho-food-scale's captures (LaneTag's decoder test)
    expect(hex(renphoFrame(170, true))).toBe('55AA100004000000AABD');
    expect(hex(renphoFrame(170, false))).toBe('55AA140004000000AAC1');
    expect(hex(renphoFrame(-69, true))).toBe('55AA100004FFFFFFBBCB');
  });

  it('settles after a move, tares, and is silent when off', () => {
    let t = 10;
    const s = addBleScale({ present: true, weight: 0, now: () => t });
    s.setWeight(765);
    expect(s.take()).toEqual([renphoFrame(765, false)]);
    t += SETTLE + 0.01;
    expect(s.take()).toEqual([renphoFrame(765, true)]);
    s.tare();
    t += SETTLE + 0.01;
    expect(s.take()).toEqual([renphoFrame(0, true)]);
    s.setPresent(false);
    expect(s.take()).toEqual([]);
    s.setPresent(true);                 // on again: its own zero
    t += SETTLE + 0.01;
    expect(s.take()).toEqual([renphoFrame(765, true)]);
  });
});

describe('the V400 pad\'s Bluetooth on the Peripherals card', () => {
  afterEach(() => { vi.unstubAllGlobals(); });
  const storage = (saved: Record<string, unknown> = {}) => vi.stubGlobal('localStorage', {
    getItem: () => JSON.stringify(saved), setItem: () => {},
  });

  it('a Bluetooth scale alone loads LaneTag for Klipper', () => {
    storage({ ble: true, probe: true });
    const s = loadPeripherals('flsunv400');
    expect(peripheralsConfig(s, 'flsunv400')).toContain('[lanetag_klipper]\n# no Spoolman here');
    expect(bleSetup(s, 'flsunv400')).toEqual({ adapter: true, kernel: '7.3.0-kiln-v400', present: true, weight: 0 });
  });

  it('FLSun\'s 4.9 kernel: no adapter; only the V400 has one here', () => {
    storage({ ble: true, kernel: 'flsun', blePresent: false });
    const s = loadPeripherals('flsunv400');
    expect(bleSetup(s, 'flsunv400')).toEqual({ adapter: false, kernel: '4.9.191', present: false, weight: 0 });
    expect(bleSetup(s, 'flsunt1')).toBeUndefined();
    storage({});
    expect(bleSetup(loadPeripherals('flsunv400'), 'flsunv400')).toBeUndefined();   // no LaneTag at all
    expect(peripheralsConfig({ ...loadPeripherals('flsunt1'), ble: true }, 'flsunt1')).not.toContain('lanetag');
  });
});
