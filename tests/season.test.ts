import { describe, expect, it } from 'vitest';
import { isChristmas } from '../src/xmas/season';

describe('Christmas week', () => {
  const on = (y: number, m: number, d: number, h = 12) => isChristmas(new Date(y, m - 1, d, h));
  it('is December 20 to 26, every year, by the local clock', () => {
    for (const y of [2026, 2027, 2040]) {
      expect(on(y, 12, 19, 23)).toBe(false);
      expect(on(y, 12, 20, 0)).toBe(true);
      expect(on(y, 12, 25)).toBe(true);
      expect(on(y, 12, 26, 23)).toBe(true);
      expect(on(y, 12, 27, 0)).toBe(false);
      expect(on(y, 11, 25)).toBe(false);
      expect(on(y, 1, 25)).toBe(false);
    }
  });
  it('?xmas= overrides the date', () => {
    expect(isChristmas(new Date(2026, 6, 1), '1')).toBe(true);
    expect(isChristmas(new Date(2026, 6, 1), '')).toBe(true);
    expect(isChristmas(new Date(2026, 11, 24), '0')).toBe(false);
  });
});
