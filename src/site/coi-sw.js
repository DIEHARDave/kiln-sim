// Cross-origin isolation for the simulator's pages on a host that can't
// send the headers (GitHub Pages): this service worker adds them to every
// response in its scope, so the page gets shared memory (HelixScreen's
// threads: src/helix/). Registered only when HelixScreen is asked for
// (src/coi.ts). Everything the page loads is from this site.
//
// Copyright (C) 2026  Hunter Laux
// This file may be distributed under the terms of the GNU GPLv3 license.

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('fetch', (e) => {
  const req = e.request;
  // (a request that may only come from the cache can't be refetched here)
  if (req.cache === 'only-if-cached' && req.mode !== 'same-origin') return;
  if (new URL(req.url).origin !== self.location.origin) return;
  e.respondWith((async () => {
    const r = await fetch(req);
    if (r.status === 0) return r;
    const headers = new Headers(r.headers);
    headers.set('Cross-Origin-Opener-Policy', 'same-origin');
    headers.set('Cross-Origin-Embedder-Policy', 'require-corp');
    headers.set('Cross-Origin-Resource-Policy', 'same-origin');
    return new Response(r.body, { status: r.status, statusText: r.statusText, headers });
  })());
});
