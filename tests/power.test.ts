// The printer's power (src/power.ts): off across a reload, the disk kept and
// given back once, and a browser that keeps no site data.
//
// This file may be distributed under the terms of the GNU GPLv3 license.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DiskFiles } from '../src/emu/disk';
import { isOff, offSince, plugIn, pullPlug, takeDisk } from '../src/power';
import { store, stored } from '../src/storage';

const DISK = { '/x': new Uint8Array([1, 2]) } as unknown as DiskFiles;

/** As much of IndexedDB as power.ts uses, over a Map */
function fakeIndexedDB() {
  const data = new Map<string, unknown>();
  const request = (run: () => unknown) => {
    const r: Record<string, unknown> = {};
    queueMicrotask(() => { r.result = run(); (r.onsuccess as () => void)(); });
    return r;
  };
  const objects = {
    put: (v: unknown, k: string) => request(() => { data.set(k, v); return k; }),
    get: (k: string) => request(() => data.get(k)),
    delete: (k: string) => request(() => { data.delete(k); }),
  };
  return { open: () => request(() => ({ transaction: () => ({ objectStore: () => objects }), close: () => {} })) };
}
function fakeStorage() {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => { m.set(k, v); },
    removeItem: (k: string) => { m.delete(k); },
  };
}
const blocked = new Proxy({}, { get: () => { throw new DOMException('blocked', 'SecurityError'); } });

beforeEach(() => {
  vi.stubGlobal('localStorage', fakeStorage());
  vi.stubGlobal('indexedDB', fakeIndexedDB());
});
afterEach(() => vi.unstubAllGlobals());

describe('the power', () => {
  it('is on until the plug is pulled, for that printer only', async () => {
    expect(isOff('emu:a')).toBe(false);
    expect(await pullPlug('emu:a', DISK)).toBe(true);
    expect(isOff('emu:a')).toBe(true);
    expect(isOff('emu:b')).toBe(false);
    expect(Number.isNaN(Date.parse(offSince('emu:a')!))).toBe(false);
  });

  it('gives the disk back once, when the power is back', async () => {
    await pullPlug('emu:a', DISK);
    expect(await takeDisk('emu:a')).toBeUndefined(); // still off
    plugIn('emu:a');
    expect(isOff('emu:a')).toBe(false);
    expect(await takeDisk('emu:a')).toEqual(DISK);
    expect(await takeDisk('emu:a')).toBeUndefined();
  });

  it('does not stay off in a browser that keeps nothing', async () => {
    vi.stubGlobal('localStorage', blocked);
    expect(isOff('emu:a')).toBe(false);
    expect(offSince('emu:a')).toBeNull();
    expect(await pullPlug('emu:a', DISK)).toBe(false);
    expect(() => plugIn('emu:a')).not.toThrow();
    vi.stubGlobal('localStorage', fakeStorage());
    vi.stubGlobal('indexedDB', { open: () => { throw new Error('no IndexedDB'); } });
    expect(await pullPlug('emu:a', DISK)).toBe(false);
    expect(isOff('emu:a')).toBe(false);
    expect(await takeDisk('emu:a')).toBeUndefined();
  });
});

describe('storage', () => {
  it('saves, reads and removes', () => {
    expect(stored('k')).toBeNull();
    expect(store('k', 'v')).toBe(true);
    expect(stored('k')).toBe('v');
    expect(store('k', null)).toBe(true);
    expect(stored('k')).toBeNull();
  });

  it('does without', () => {
    vi.stubGlobal('localStorage', blocked);
    expect(stored('k')).toBeNull();
    expect(store('k', 'v')).toBe(false);
    expect(store('k', null)).toBe(false);
  });
});
