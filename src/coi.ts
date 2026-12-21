// Cross-origin isolation on demand (src/site/coi-sw.js): when the page asks
// for something that needs shared memory and the host didn't isolate it,
// register the service worker that adds the headers and load the page
// again, once. Resolves true when the page is (or already was) isolated;
// false when it can't be (no service workers, or the reload didn't take).
//
// Copyright (C) 2026  Hunter Laux
// This file may be distributed under the terms of the GNU GPLv3 license.

const TRIED = 'kiln-coi-reload';

/**
 * Will ensureIsolated() load the page again? (Not isolated yet, and a
 * service worker can do it, and it hasn't been tried this session.) A page
 * that reloads starts nothing that needs isolation meanwhile.
 */
export function isolationReloadPending(): boolean {
  return !globalThis.crossOriginIsolated && 'serviceWorker' in navigator && window.isSecureContext
    && !sessionStorage.getItem(TRIED);
}

export async function ensureIsolated(): Promise<boolean> {
  if (globalThis.crossOriginIsolated) {
    sessionStorage.removeItem(TRIED);
    return true;
  }
  if (!('serviceWorker' in navigator) || !window.isSecureContext) return false;
  if (sessionStorage.getItem(TRIED)) return false; // reloaded already and still not isolated
  const base = import.meta.env.BASE_URL;
  try {
    await navigator.serviceWorker.register(`${base}coi-sw.js`, { scope: base });
    await navigator.serviceWorker.ready;
  } catch {
    // no worker after all: the page loads again without isolation (and,
    // tried, starts what it can), as isolationReloadPending() promised
  }
  sessionStorage.setItem(TRIED, '1');
  location.reload();
  return new Promise(() => {}); // the page goes away
}
