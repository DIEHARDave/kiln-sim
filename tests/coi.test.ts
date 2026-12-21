// Cross-origin isolation on demand (src/coi.ts): a reload without the
// service worker (its file missing, as /sim/ before it served coi-sw.js)
// tries again on the next load instead of giving up for the tab; a page the
// worker already serves and still isn't isolated gives up; at most
// MAX_TRIES reloads in a row, and a load the user starts gets fresh tries.
//
// Copyright (C) 2026  Hunter Laux
// This file may be distributed under the terms of the GNU GPLv3 license.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ensureIsolated, isolationReloadPending, MAX_TRIES, noteLoad } from '../src/coi';

let store: Map<string, string>;
let reloads: number;
let controller: object | null;
let registerOk: boolean;

function setup(isolated = false): void {
  vi.stubGlobal('crossOriginIsolated', isolated);
  vi.stubGlobal('sessionStorage', {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  });
  vi.stubGlobal('window', { isSecureContext: true });
  vi.stubGlobal('location', { reload: () => { reloads++; } });
  vi.stubGlobal('navigator', {
    serviceWorker: {
      get controller() { return controller; },
      register: async () => { if (!registerOk) throw new Error('404'); },
      ready: Promise.resolve(),
    },
  });
}

/** One page load: ensureIsolated() reloads (never resolves) or returns. */
async function load(): Promise<'reload' | boolean> {
  noteLoad();
  const before = reloads;
  const r = await Promise.race([ensureIsolated(), new Promise<'pending'>((res) => setTimeout(() => res('pending'), 10))]);
  return reloads > before ? 'reload' : (r as boolean);
}

beforeEach(() => {
  store = new Map(); reloads = 0; controller = null; registerOk = true;
  setup();
});
afterEach(() => vi.unstubAllGlobals());

describe('cross-origin isolation', () => {
  it('an isolated page needs nothing and clears the tries', async () => {
    store.set('kiln-coi-reload', '2');
    setup(true);
    expect(isolationReloadPending()).toBe(false);
    expect(await load()).toBe(true);
    expect(store.has('kiln-coi-reload')).toBe(false);
  });

  it('registers the worker and reloads once on a first visit', async () => {
    expect(isolationReloadPending()).toBe(true);
    expect(await load()).toBe('reload');
    expect(store.get('kiln-coi-reload')).toBe('1');
  });

  it('gives up when the worker serves the page and it still is not isolated', async () => {
    await load(); // first visit: registers and reloads
    controller = {}; // the reload comes back under the worker, still not isolated
    noteLoad();
    expect(isolationReloadPending()).toBe(false);
    expect(await ensureIsolated()).toBe(false);
    expect(reloads).toBe(1);
  });

  it('tries again after a reload without the worker (a stuck tab from the old code included)', async () => {
    store.set('kiln-coi-reload', '1'); // what the old code left in a tab where coi-sw.js was missing
    controller = null;
    expect(isolationReloadPending()).toBe(true);
    expect(await load()).toBe('reload');
  });

  it('stops after MAX_TRIES reloads in a row when the worker never takes over', async () => {
    registerOk = false;
    for (let i = 0; i < MAX_TRIES; i++) expect(await load()).toBe('reload');
    expect(await load()).toBe(false);
    expect(reloads).toBe(MAX_TRIES);
  });

  it('a reload by the user after giving up tries again (the site fixed meanwhile)', async () => {
    registerOk = false;
    for (let i = 0; i < MAX_TRIES; i++) await load();
    expect(await load()).toBe(false); // gave up
    registerOk = true; // coi-sw.js deployed
    expect(await load()).toBe('reload'); // the user's reload: no marker, fresh tries
    expect(store.get('kiln-coi-reload')).toBe('1');
  });

  it('no service worker or no secure context: no reload', async () => {
    vi.stubGlobal('navigator', {});
    expect(isolationReloadPending()).toBe(false);
    expect(await load()).toBe(false);
    setup();
    vi.stubGlobal('window', { isSecureContext: false });
    expect(await load()).toBe(false);
  });
});
