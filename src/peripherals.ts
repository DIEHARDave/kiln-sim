// The Peripherals card: what is plugged into the printer's host besides
// its boards. So far a card reader: a PN532 NFC reader on a USB-serial
// adapter (src/emu/pn532.js), read by LaneTag for Klipper (lanetag-
// klipper, Kiln OS's lanetag_klipper plugin, as it is: py/kiln_lanetag.py),
// and a tag to lay on it. Adding the reader puts the plugin's section in
// the printer's config (kiln-sim-peripherals.cfg), so it restarts the
// printer; plugging it in and out and the tag are live. And a USB camera:
// the chamber from the 3D view, served as Kiln serves a camera (server/
// camera.py, ustreamer's /webcam/) and registered with Moonraker; live.
//
// This file may be distributed under the terms of the GNU GPLv3 license.

import type { Card } from './cards';
import { ntag215, openspoolNdef, uidFor } from './emu/pn532.js';

export interface PeripheralState {
  reader: boolean;          // the card reader is part of this printer (its plugin configured)
  plugged: boolean;         // ... and plugged in
  tag: string | null;       // the tag on it (TAGS' id)
  camera: boolean;          // a USB camera plugged in
}
export interface TagImage { uid: number[]; memory: Uint8Array }

export const READER_PATH = '/dev/ttyUSB0';

// Spools' tags as their makers' writers leave them (OpenSpool), and a
// blank one for NFC_WRITE
export const TAGS: { id: string; label: string; spool?: Record<string, string | number> }[] = [
  { id: 'pla-red', label: 'PLA red (OpenSpool)',
    spool: { type: 'PLA', color_hex: 'E53935', brand: 'Generic', min_temp: 190, max_temp: 220, bed_min_temp: 50, bed_max_temp: 60, weight: 1000 } },
  { id: 'petg-black', label: 'PETG black (OpenSpool)',
    spool: { type: 'PETG', color_hex: '1A1A1A', brand: 'Generic', min_temp: 230, max_temp: 250, bed_min_temp: 70, bed_max_temp: 80, weight: 1000 } },
  { id: 'pla-silk-gold', label: 'PLA Silk gold (OpenSpool)',
    spool: { type: 'PLA', subtype: 'Silk', color_hex: 'D4AF37', brand: 'Generic', min_temp: 200, max_temp: 230, bed_min_temp: 50, bed_max_temp: 60, weight: 1000 } },
  { id: 'blank', label: 'Blank NTAG215 (for NFC_WRITE)' },
];

const key = (printer: string) => `kiln-sim.peripherals.${printer}`;

export function loadPeripherals(printer: string): PeripheralState {
  try {
    const s = JSON.parse(localStorage.getItem(key(printer)) ?? '{}');
    return { reader: !!s.reader, plugged: s.plugged !== false, tag: typeof s.tag === 'string' ? s.tag : null,
             camera: !!s.camera };
  } catch {
    return { reader: false, plugged: true, tag: null, camera: false };
  }
}
function save(printer: string, s: PeripheralState): void {
  localStorage.setItem(key(printer), JSON.stringify(s));
}

/** kiln-sim-peripherals.cfg for these peripherals ('' : none) */
export function peripheralsConfig(s: PeripheralState): string {
  if (!s.reader) return '';
  return [
    '# The page\'s Peripherals card: a PN532 card reader (src/emu/pn532.js)',
    '[lanetag_klipper]',
    'reader: pn532',
    `device: ${READER_PATH}`,
    '# no Spoolman here: spools in Moonraker\'s database',
    'spoolman: False',
    '',
  ].join('\n');
}

/** The tag `id` as a new one holds it (null: none) */
export function tagImage(id: string | null): TagImage | null {
  const t = TAGS.find((x) => x.id === id);
  if (!t) return null;
  const uid = uidFor(t.id);
  return { uid, memory: ntag215(uid, t.spool ? openspoolNdef(t.spool as never) : []) };
}

export interface PeripheralsHooks {
  printer: string;                       // the printer's profile id
  canRestart(): boolean;                 // asks first while a print runs
  plug(on: boolean): void;               // live, when the printer runs
  setTag(tag: TagImage | null): void;    // live
  setCamera(on: boolean): void;          // live
  server: Promise<boolean>;              // server/ runs (the camera needs its camera.py)
}

export function peripheralsCard(card: Card, state: PeripheralState, h: PeripheralsHooks): void {
  const body = card.body;
  body.classList.add('periph');
  const status = () => {
    const parts = [];
    if (state.reader) {
      parts.push(!state.plugged ? 'reader unplugged'
        : state.tag ? `tag: ${TAGS.find((t) => t.id === state.tag)?.label.split(' (')[0] ?? state.tag}` : 'reader, no tag');
    }
    if (state.camera) parts.push('camera');
    card.setStatus(parts.join(', ') || 'none');
  };
  const row = (label: string, control: HTMLElement, note = '') => {
    const r = document.createElement('div');
    r.className = 'set-row';
    const l = document.createElement('span');
    l.className = 'set-label';
    l.textContent = label;
    r.append(l, control);
    if (note) {
      const n = document.createElement('small');
      n.textContent = note;
      r.appendChild(n);
    }
    body.appendChild(r);
    return r;
  };
  const seg = (options: [string, string][], value: () => string, pick: (v: string) => void, label: string) => {
    const s = document.createElement('span');
    s.className = 'card-seg';
    s.setAttribute('role', 'radiogroup');
    s.setAttribute('aria-label', label);
    const mark = () => s.querySelectorAll('button').forEach((b) => {
      const on = b.dataset.v === value();
      b.classList.toggle('on', on);
      b.setAttribute('aria-checked', String(on));
    });
    for (const [v, text] of options) {
      const b = document.createElement('button');
      b.type = 'button';
      b.dataset.v = v;
      b.textContent = text;
      b.setAttribute('role', 'radio');
      b.addEventListener('click', () => { pick(v); mark(); });
      s.appendChild(b);
    }
    mark();
    return s;
  };

  row('Card reader', seg([['off', 'None'], ['pn532', 'PN532 (USB)']],
    () => (state.reader ? 'pn532' : 'off'), (v) => {
      if ((v === 'pn532') === state.reader || !h.canRestart()) return;
      state.reader = v === 'pn532';
      save(h.printer, state);
      location.reload();
    }, 'Card reader'),
    'An NFC reader for spool tags, read by LaneTag for Klipper (lanetag_klipper). Adding or removing it restarts the printer');

  // the camera, live: before the reader's rows, which stop here without one
  const camRow = row('Camera', seg([['off', 'None'], ['usb', 'USB camera']],
    () => (state.camera ? 'usb' : 'off'), (v) => {
      state.camera = v === 'usb';
      save(h.printer, state);
      h.setCamera(state.camera);
      preview();
      status();
    }, 'Camera'), 'A UVC camera in the chamber: Kiln serves it at /webcam/ and adds it to Moonraker\'s webcams (HelixScreen, slicers)');
  const view = document.createElement('img');
  view.className = 'periph-cam';
  view.alt = 'The camera\'s stream, as Moonraker\'s clients get it';
  const preview = () => {
    view.hidden = !state.camera;
    // the stream itself, through server/'s camera: what HelixScreen gets
    view.src = state.camera ? `/kiln-camera/webcam/stream?t=${Date.now()}` : '';
  };
  // no picture yet (the first frames, or server/'s camera restarting): again
  view.addEventListener('error', () => { if (state.camera) setTimeout(preview, 2000); });
  camRow.appendChild(view);
  camRow.hidden = true;
  void h.server.then((on) => {
    camRow.hidden = false;
    if (!on) {
      (camRow.querySelector('.card-seg') as HTMLElement).hidden = true;
      (camRow.querySelector('small') as HTMLElement).textContent = 'Needs server/ (its camera.py serves the stream): it isn\'t running';
      return;
    }
    // the picture comes a moment after the frames start
    setTimeout(preview, 1500);
  });

  if (!state.reader) { status(); return; }

  row('Plugged in', seg([['in', 'In'], ['out', 'Out']], () => (state.plugged ? 'in' : 'out'), (v) => {
    state.plugged = v === 'in';
    save(h.printer, state);
    h.plug(state.plugged);
    status();
  }, 'Card reader plugged in'), `Its USB-serial port, ${READER_PATH}: pulling it is what the plugin sees when the cable comes out`);

  const pick = document.createElement('select');
  pick.className = 'periph-tag';
  pick.setAttribute('aria-label', 'Tag');
  for (const t of TAGS) pick.add(new Option(t.label, t.id));
  pick.value = state.tag ?? TAGS[0].id;
  const lay = document.createElement('button');
  lay.type = 'button';
  lay.className = 'set-button';
  const mark = () => {
    lay.textContent = state.tag ? 'Take it off' : 'Lay it on the reader';
    lay.classList.toggle('on', !!state.tag);
    pick.disabled = !!state.tag;
  };
  lay.addEventListener('click', () => {
    state.tag = state.tag ? null : pick.value;
    save(h.printer, state);
    h.setTag(tagImage(state.tag));
    mark();
    status();
  });
  const tagBox = document.createElement('span');
  tagBox.className = 'periph-tagbox';
  tagBox.append(pick, lay);
  row('Tag', tagBox, 'A spool\'s NFC tag (NTAG215). Laid on, the plugin reads it and asks which slot it goes to');
  mark();
  status();
}
