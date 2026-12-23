// Sleigh the Demons on the simulator's touchscreen: the picture, keys,
// touch and sound for the game's WebAssembly build (sleigh/sl_net_page.c).
// The sound is the game's own audio.js, which asks for "lump/NAME": here
// that comes out of the game's data file. To the simulator's page (the
// frame's parent): {sleigh: 'playing' | 'sound' | 'ended' | 'failed'}; from
// it: {sleigh: 'mute', on} and {sleigh: 'end'}.
//
// Copyright (C) 2026  Hunter Laux
// SPDX-License-Identifier: GPL-2.0-or-later
/* global Sound */
import createSleigh from './sleigh.mjs';

const view = document.getElementById('view');
const note = document.getElementById('note');
const tell = (sleigh, more = {}) => parent.postMessage({ sleigh, ...more }, location.origin);

// doomkeys.h, sl.h
const K = { RIGHT: 0xae, LEFT: 0xac, UP: 0xad, DOWN: 0xaf, SL: 0xa0, SR: 0xa1, USE: 0xa2, FIRE: 0xa3, SHIFT: 0xb6, ESC: 27, ENTER: 13, TAB: 9 };
const MENU = 1;
const W = 320, H = 200;

const g = view.getContext('2d', { alpha: false });
const img = g.createImageData(W, H);
const px = new Uint32Array(img.data.buffer);
const pal = new Uint32Array(256);
let state = 0, game = null, over = false;

const realFetch = window.fetch.bind(window);
window.fetch = (url, opt) => {
  const m = /^lump\/(\w+)/.exec(String(url));
  if (!m) return realFetch(url, opt);
  const p = game ? game.ccall('page_lump', 'number', ['string'], [m[1]]) : 0;
  const n = p ? game._page_lump_len() : 0;
  return Promise.resolve(n ? new Response(game.HEAPU8.slice(p, p + n)) : new Response(null, { status: 404 }));
};

const text = (b, i) => { let s = ''; for (; i < b.length && b[i]; i++) s += String.fromCharCode(b[i]); return s; };
function event(b) {
  switch (String.fromCharCode(b[0])) {
    case 'S': void Sound.sfx(b[1], b[2], b[3], text(b, 4)); break;
    case 'U': Sound.update(b[1], b[2], b[3]); break;
    case 'X': Sound.stop(b[1]); break;
    case 'V': Sound.setVolume(b[1]); break;
    case 'Z': Sound.pause(!!b[1]); break;
    case 'M': Sound.setVolume(b[2]); void Sound.play(text(b, 4), !!b[1]); break;
    case 'N': Sound.stopMusic(); break;
  }
}

function ended(why) {
  if (over) return;
  over = true;
  Sound.pause(true);
  tell(why);
}

// Browsers let a page make sound only after a click or a key on it
let heard = false;
function hear() {
  Sound.start();
  if (!heard) { heard = true; tell('sound'); }
}

// ---- keys: as on the game's own page ----------------------------------------
const map = { ArrowRight: K.RIGHT, ArrowLeft: K.LEFT, ArrowUp: K.UP, ArrowDown: K.DOWN, KeyW: K.UP, KeyS: K.DOWN, KeyA: K.SL, KeyD: K.SR,
  ControlLeft: K.FIRE, ControlRight: K.FIRE, KeyX: K.FIRE, Space: K.USE, KeyE: K.USE, ShiftLeft: K.SHIFT, ShiftRight: K.SHIFT,
  Escape: K.ESC, Enter: K.ENTER, NumpadEnter: K.ENTER, KeyM: K.TAB, KeyY: 121, KeyN: 110, Minus: 45, Equal: 61 };
for (let i = 1; i < 8; i++) map[`Digit${i}`] = 48 + i;
const held = new Map(); // physical key -> the game's key when it went down
const isDown = (k) => [...held.values()].includes(k);
addEventListener('keydown', (e) => {
  let k = map[e.code];
  if (k === undefined || e.metaKey || e.altKey || !game || over) return;
  e.preventDefault();
  hear();
  if (state & MENU && e.code === 'Space') k = K.ENTER;
  if (e.repeat) { if (state & MENU && held.has(e.code)) game._page_key(1, held.get(e.code)); return; }
  if (held.has(e.code)) return;
  if (!isDown(k)) game._page_key(1, k);
  held.set(e.code, k);
});
addEventListener('keyup', (e) => {
  const k = held.get(e.code);
  if (k === undefined) return;
  held.delete(e.code);
  e.preventDefault();
  if (game && !over && !isDown(k)) game._page_key(0, k);
});
function letGo() {
  held.clear();
  if (game && !over) { game._page_touch(0, 0, 0); game._page_release(); }
}
addEventListener('blur', letGo);
setInterval(() => { if (game && !over && (held.size || finger !== null)) game._page_still_held(); }, 500);

// ---- touch: the zones of the printer's 800x480 screen (sl_touch.c) ----------
let finger = null;
function touch(e) {
  const r = view.getBoundingClientRect();
  const at = (v, from, size, n) => Math.max(0, Math.min(n - 1, Math.floor(((v - from) / size) * n)));
  game._page_touch(1, at(e.clientX, r.left, r.width, 800), at(e.clientY, r.top, r.height, 480));
}
view.addEventListener('pointerdown', (e) => {
  view.focus();
  hear();
  if (!game || over || finger !== null) return;
  finger = e.pointerId;
  view.setPointerCapture(finger);
  touch(e);
});
view.addEventListener('pointermove', (e) => { if (e.pointerId === finger && !over) touch(e); });
for (const t of ['pointerup', 'pointercancel']) view.addEventListener(t, (e) => {
  if (e.pointerId !== finger) return;
  finger = null;
  // the game reads the keys once a tic: a short tap stays down for two
  setTimeout(() => { if (game && !over && finger === null) game._page_touch(0, 0, 0); }, 70);
});
view.addEventListener('contextmenu', (e) => e.preventDefault());

// a file dropped on the frame must not replace the game
for (const t of ['dragover', 'drop']) addEventListener(t, (e) => e.preventDefault());
document.addEventListener('visibilitychange', () => {
  letGo();
  if (game && !over) game._page_visible(document.hidden ? 0 : 1);
  Sound.pause(document.hidden);
});
addEventListener('message', (e) => {
  if (e.origin !== location.origin || e.source !== parent) return;
  if (e.data?.sleigh === 'mute') Sound.set(!!e.data.on);
  else if (e.data?.sleigh === 'end') ended('ended');
});

try {
  const [m, wad] = await Promise.all([
    createSleigh({
      onFrame(p, rgb) {
        const mem = game.HEAPU8;
        for (let i = 0; i < 256; i++) pal[i] = 0xff000000 | mem[rgb + i * 3 + 2] << 16 | mem[rgb + i * 3 + 1] << 8 | mem[rgb + i * 3];
        for (let i = 0; i < W * H; i++) px[i] = pal[mem[p + i]];
        g.putImageData(img, 0, 0);
        if (note.textContent) { note.textContent = ''; tell('playing'); }
      },
      onEvent: event,
      onState(s) { state = s; },
      onExit() { ended('ended'); },
      onAbort(why) { ended('failed'); console.error('[sleigh]', why); },
      print: () => {},
      printErr: (s) => console.warn('[sleigh]', s),
    }),
    realFetch('sleigh.wad').then((r) => { if (!r.ok) throw new Error(`sleigh.wad: ${r.status}`); return r.arrayBuffer(); }),
  ]);
  // settings and saved games: kept in the browser
  const FS = m.FS;
  FS.mkdir('/save');
  const sync = (load) => new Promise((ok) => FS.syncfs(load, ok));
  try { FS.mount(FS.filesystems.IDBFS, {}, '/save'); await sync(true); } catch { /* private window: fresh each time */ }
  let saving = false;
  setInterval(() => { if (!saving) { saving = true; void sync(false).finally(() => { saving = false; }); } }, 5000);
  FS.writeFile('/sleigh.wad', new Uint8Array(wad));
  game = m;
  if (document.hidden) m._page_visible(0);
  m.callMain(['-iwad', '/sleigh.wad', '-home', '/save']);
} catch (e) {
  if (!over) { console.error('[sleigh]', e); ended('failed'); }
}
