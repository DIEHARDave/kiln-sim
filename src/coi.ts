// Cross-origin isolation on demand (src/site/coi-sw.js): when the page asks
// for something that needs shared memory and the host didn't isolate it,
// register the service worker that adds the headers and load the page
// again. Resolves true when the page is (or already was) isolated; false
// when it can't be (no service workers, or the worker already serves the
// page and it still isn't isolated).
//
// Only a reload under the worker counts as a real try. A reload without it
// (the worker's file missing, its registration failed, or the page came
// back before the worker took over) tries again on the next load, up to
// MAX_TRIES reloads in a row. The limit counts only this module's own
// reloads: a load the user starts (a reload, a link) gets fresh tries, so
// a failure that has since been fixed (as /sim/ before it served
// coi-sw.js) never sticks to the tab.
//
// Copyright (C) 2026  Hunter Laux
// This file may be distributed under the terms of the GNU GPLv3 license.

const TRIED = 'kiln-coi-reload';
const OURS = 'kiln-coi-reloading';
/** Reloads in a row the page makes for isolation before it gives up (a loop guard). */
export const MAX_TRIES = 3;

/**
 * At each page load: was it this module's own reload? If not, the user
 * loaded the page, and the tries start over.
 */
export function noteLoad(): void {
  if (sessionStorage.getItem(OURS)) sessionStorage.removeItem(OURS);
  else sessionStorage.removeItem(TRIED);
}
if (typeof sessionStorage !== 'undefined') noteLoad();

function tries(): number {
  return Number.parseInt(sessionStorage.getItem(TRIED) ?? '0', 10) || 0;
}

/** Is the page served through the service worker already? */
function underWorker(): boolean {
  return !!navigator.serviceWorker?.controller;
}

/**
 * Will ensureIsolated() load the page again? (Not isolated yet, a service
 * worker can do it, it isn't already serving the page after a try, and the
 * tab has tries left.) A page that reloads starts nothing that needs
 * isolation meanwhile.
 */
export function isolationReloadPending(): boolean {
  if (globalThis.crossOriginIsolated) return false;
  if (!('serviceWorker' in navigator) || !window.isSecureContext) return false;
  const n = tries();
  if (n > 0 && underWorker()) return false; // the worker serves the page and it still isn't isolated
  return n < MAX_TRIES;
}

export async function ensureIsolated(): Promise<boolean> {
  if (globalThis.crossOriginIsolated) {
    sessionStorage.removeItem(TRIED);
    sessionStorage.removeItem(OURS);
    return true;
  }
  if (!isolationReloadPending()) return false;
  const base = import.meta.env.BASE_URL;
  try {
    await navigator.serviceWorker.register(`${base}coi-sw.js`, { scope: base });
    await navigator.serviceWorker.ready;
  } catch {
    // no worker this time: the page loads again without isolation, and the
    // next load tries again while the tab has tries left
  }
  sessionStorage.setItem(TRIED, String(tries() + 1));
  sessionStorage.setItem(OURS, '1');
  location.reload();
  return new Promise(() => {}); // the page goes away
}
