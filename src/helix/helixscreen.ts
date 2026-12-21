// HelixScreen, the Creator 5's touch screen, on the page: Kiln's HelixScreen
// built for WebAssembly (py/stage_helix.sh), drawing on a canvas, its
// Moonraker connection going to the simulated printer's (moonshim.ts in the
// Klipper engine's worker). Nothing here is fetched until the screen is
// opened: ~12 MB of program and ~10 MB of its files, compressed.
//
// It needs threads (HelixScreen starts ~90: Web Workers sharing memory), so
// the page must be cross-origin isolated (src/coi.ts), and JSPI for its
// main loop.
//
// Copyright (C) 2026  Hunter Laux
// This file may be distributed under the terms of the GNU GPLv3 license.

import type { KlipperSession } from '../emu/klippersession';

export interface HelixScreen {
  /** Stop drawing and talking to the printer (the page keeps the module) */
  stop(): void;
}

export interface HelixOptions {
  canvas: HTMLCanvasElement;
  session: KlipperSession;
  /** Where the build is served (ending in /) */
  base?: string;
  onLog?: (line: string) => void;
  onStage?: (s: string) => void;
}

/** Can this page run it? Threads need cross-origin isolation; the main loop needs JSPI */
export function helixSupported(): { ok: boolean; why?: string } {
  if (!globalThis.crossOriginIsolated) return { ok: false, why: 'the page is not cross-origin isolated (no shared memory for threads)' };
  if (!('Suspending' in WebAssembly)) return { ok: false, why: 'this browser has no JSPI (WebAssembly.Suspending)' };
  return { ok: true };
}

/** Kiln's settings for the Creator 5 image, adjusted for the page */
function pageSettings(kiln: Record<string, unknown>): Record<string, unknown> {
  const s = structuredClone(kiln) as Record<string, any>;
  // setup done (the printer's first boot asks; the page opens on the home screen)
  s.wizard_completed = true;
  if (s.printers?.default) s.printers.default.wizard_completed = true;
  // the canvas is upright (the panel is mounted turned a quarter)
  s.display = { ...(s.display ?? {}), rotate: 0, rotation_probed: true };
  // no first-run tour, no telemetry from the simulator
  s.tour = { completed: true, last_seen_version: 2 };
  s.telemetry_enabled = false;
  // the HelixPrint plugin installs on the printer's host, which the sim
  // hasn't got: its prompt stays away ("Don't ask again")
  s.plugin_install_declined = true;
  return s;
}

let started = false;

export async function startHelixScreen(o: HelixOptions): Promise<HelixScreen> {
  if (started) throw new Error('HelixScreen runs once per page');
  started = true;
  const base = o.base ?? `${import.meta.env.BASE_URL}helix/`;
  o.onStage?.('Loading HelixScreen…');
  const [factory, index, blob, kiln] = await Promise.all([
    import(/* @vite-ignore */ `${base}helix-screen.mjs`).then((m) => m.default),
    fetch(`${base}helix-assets.json`).then((r) => r.json() as Promise<[string, number, number][]>),
    fetch(`${base}helix-assets.bin`).then((r) => r.arrayBuffer()),
    fetch(`${base}settings.json`).then((r) => r.json()),
  ]);
  const bytes = new Uint8Array(blob);

  // Its WebSocket (wasm/wasm_ws_client.cpp): frames to and from the worker's
  // Moonraker; the main loop takes the queued events between frames
  const events: string[] = [];
  let live = true;
  o.session.onMoon = (e) => { if (live) events.push(`${e.client}\x01${e.ev}\x01${e.text ?? ''}`); };
  const helixWs = {
    open: (id: number) => o.session.moon(id, 'open'),
    send: (id: number, text: string) => o.session.moon(id, 'send', text),
    close: (id: number) => o.session.moon(id, 'close'),
    take: () => (live ? events.shift() ?? null : null),
  };

  // its HTTP requests (wasm/wasm_http.cpp): REST, files and thumbnails, to
  // the same Moonraker. A request to anywhere else gets no answer, as a
  // refused connection
  const helixHttp = {
    request(method: string, url: string, contentType: string, body: Uint8Array,
            done: (status: number, type: string, bytes: Uint8Array | null) => void) {
      const host = /^https?:\/\/([^/]+)/.exec(url)?.[1] ?? '';
      if (!live || (host !== '127.0.0.1:7125' && host !== 'localhost:7125')) return done(0, '', null);
      o.session.http(method, url, contentType, body).then((r) => done(r.status, r.type, r.body), () => done(0, '', null));
    },
  };

  o.onStage?.('Starting HelixScreen…');
  const M = await factory({
    canvas: o.canvas,
    helixWs,
    helixHttp,
    print: (t: string) => o.onLog?.(t),
    printErr: (t: string) => o.onLog?.(t),
    preRun: [(m: { FS: any; ENV: Record<string, string> }) => {
      const FS = m.FS;
      for (const [rel, off, len] of index) {
        const p = `/helix/${rel}`;
        FS.mkdirTree(p.slice(0, p.lastIndexOf('/')));
        FS.writeFile(p, bytes.subarray(off, off + len));
      }
      // as Kiln's S70helixscreen: data, config and cache directories
      FS.mkdirTree('/data/helixscreen/config');
      FS.mkdirTree('/data/helixscreen/cache');
      FS.writeFile('/data/helixscreen/config/settings.json', JSON.stringify(pageSettings(kiln), null, 2));
      Object.assign(m.ENV, {
        HOME: '/data/helixscreen',
        HELIX_DATA_DIR: '/helix',
        HELIX_CONFIG_DIR: '/data/helixscreen/config',
        HELIX_CACHE_DIR: '/data/helixscreen/cache',
        HELIX_DISABLE_AUTO_UPDATES: '1',
        // keys typed elsewhere on the page stay there
        SDL_EMSCRIPTEN_KEYBOARD_ELEMENT: `#${o.canvas.id}`,
      });
      FS.chdir('/helix');
    }],
  });
  o.onStage?.('');
  Promise.resolve().then(() => M.callMain(['--moonraker', 'ws://127.0.0.1:7125', '--skip-splash', '-s', `${o.canvas.width}x${o.canvas.height}`]))
    .catch((e: unknown) => o.onLog?.(`HelixScreen stopped: ${e}`));
  return {
    stop() { live = false; o.session.onMoon = null; },
  };
}
