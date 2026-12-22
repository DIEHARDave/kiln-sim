import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadPeripherals, peripheralsConfig } from '../src/peripherals';

// the page's storage: nothing saved yet
function storage(saved: Record<string, string> = {}) {
  vi.stubGlobal('localStorage', { getItem: (k: string) => saved[k] ?? null, setItem: () => {} });
}

describe('the level switch', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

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
});
