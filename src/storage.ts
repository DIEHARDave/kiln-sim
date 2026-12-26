// localStorage that never throws: a browser that blocks site data (or a
// full store) makes every access an error, and the page works without its
// saved settings.
//
// This file may be distributed under the terms of the GNU GPLv3 license.

/** What is saved under a key, or null (also when nothing can be read) */
export function stored(key: string): string | null {
  try { return localStorage.getItem(key); } catch { return null; }
}

/** Save it (null: remove it); false when the browser didn't keep it */
export function store(key: string, value: string | null): boolean {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}
