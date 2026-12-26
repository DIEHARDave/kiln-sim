import { afterEach, describe, expect, it, vi } from 'vitest';
import { uidFor } from '../src/emu/pn532.js';
import { keepTag, loadPeripherals, peripheralsConfig, readerSetup, tagImage, vdsSetup } from '../src/peripherals';

// the page's storage: nothing saved yet
function storage(saved: Record<string, string> = {}) {
  vi.stubGlobal('localStorage', { getItem: (k: string) => saved[k] ?? null, setItem: (k: string, v: string) => { saved[k] = v; } });
}
const saved = (printer: string, s: object) => storage({ [`kiln-sim.peripherals.${printer}`]: JSON.stringify(s) });

afterEach(() => { vi.unstubAllGlobals(); });

describe('the level switch', () => {
  it('starts unplugged on the V400 and plugged in on the T1', () => {
    storage();
    expect(loadPeripherals('flsunv400').probe).toBe(false);
    expect(loadPeripherals('flsunt1').probe).toBe(true);
  });

  it('keeps what the card set', () => {
    storage({ 'kiln-sim.peripherals.flsunv400': JSON.stringify({ probe: true }) });
    expect(loadPeripherals('flsunv400').probe).toBe(true);
  });

  it('unplugged, turns Kiln\'s probing off in the config', () => {
    storage();
    const cfg = peripheralsConfig(loadPeripherals('flsunv400'), 'flsunv400');
    expect(cfg).toContain('[gcode_macro _KILN_PROBE]\nvariable_enabled: False');
  });

  it('plugged in, or on a printer without the guard, adds nothing', () => {
    storage();
    expect(peripheralsConfig(loadPeripherals('flsunt1'), 'flsunt1')).not.toContain('_KILN_PROBE');
    const c5 = { ...loadPeripherals('creator5pro'), probe: false };
    expect(peripheralsConfig(c5, 'creator5pro')).toBe('');
  });

  it('gets the ports Linux gives it', () => {
    saved('flsunt1', { reader: true, vds: true });
    let s = loadPeripherals('flsunt1');
    expect(readerSetup(s)?.path).toBe('/dev/ttyUSB0');
    expect(vdsSetup(s, 'flsunt1')?.path).toBe('/dev/ttyUSB1');
    expect(vdsSetup(s, 'creator5pro')?.path).toBe('/dev/ttyS3');
    // the Creator 5's is its own port, there without a dryer too
    expect(vdsSetup(s, 'creator5pro')?.socket).toBe(true);
    expect(vdsSetup(s, 'flsunt1')?.socket).toBe(false);
    saved('flsunt1', { reader: true, bridge: true, vds: true });
    s = loadPeripherals('flsunt1');
    expect(readerSetup(s)?.path).toBe('/dev/ttyACM0');
    expect(vdsSetup(s, 'flsunt1')?.path).toBe('/dev/ttyUSB0');
  });
});

describe('a tag the printer wrote', () => {
  it('keeps it, through a reload and off the reader', () => {
    storage();
    const s = loadPeripherals('flsunt1');
    const tag = tagImage('blank')!;
    tag.memory.set([1, 2, 0xab, 0xff], 16);
    expect(keepTag('flsunt1', s, tag)).toBe('blank');
    const again = loadPeripherals('flsunt1');
    expect(tagImage('blank', again.written)).toEqual(tag);
    expect(tagImage('blank')!.memory).not.toEqual(tag.memory);
    // the others are as new
    expect(tagImage('pla-red', again.written)).toEqual(tagImage('pla-red'));
    again.reader = true; again.tag = 'blank';
    expect(readerSetup(again)?.tag).toEqual(tag);
  });

  it('is one of the page\'s, and whole', () => {
    storage();
    const s = loadPeripherals('flsunt1');
    expect(keepTag('flsunt1', s, { uid: uidFor('no such tag'), memory: new Uint8Array(540) })).toBeNull();
    for (const written of ['x', null, { blank: 'ff' }, { blank: 5 }, { other: 'ff' }]) {
      saved('flsunt1', { written });
      expect(loadPeripherals('flsunt1').written).toEqual({});
    }
  });
});
