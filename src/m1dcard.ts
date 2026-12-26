// The M1D's Peripherals card: the filament in its seven lanes, the six
// nozzles in their docks and the boards it can do without, put in or taken
// out by hand (kiln_m1d.py's POST /peripherals). The world on the server keeps them; the card shows
// what it says.
//
// This file may be distributed under the terms of the GNU GPLv3 license.

import type { Card } from './cards';
import type { M1dPath } from './emu/m1dfollow';

type Post = (change: Record<string, unknown>) => Promise<unknown>;

export function m1dCard(card: Card, post: Post): (s: M1dPath['state']) => void {
  card.body.classList.add('periph');
  const buttons: { b: HTMLButtonElement; on: (s: M1dPath['state']) => boolean }[] = [];
  const row = (label: string, note: string, tools: number[], change: (n: number, on: boolean) => Record<string, unknown>,
               on: (n: number, s: M1dPath['state']) => boolean, name = (n: number) => `T${n}`) => {
    const r = document.createElement('div');
    r.className = 'set-row';
    const l = document.createElement('span');
    l.className = 'set-label';
    l.textContent = label;
    const seg = document.createElement('span');
    seg.className = 'card-seg';
    seg.setAttribute('role', 'group');
    seg.setAttribute('aria-label', label);
    for (const n of tools) {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = name(n);
      b.disabled = true;
      b.addEventListener('click', () => void post(change(n, !b.classList.contains('on'))));
      buttons.push({ b, on: (s) => on(n, s) });
      seg.appendChild(b);
    }
    const small = document.createElement('small');
    small.textContent = note;
    r.append(l, seg, small);
    card.body.appendChild(r);
  };
  row('Filament', 'Lit: a spool is in that lane. Click to put it in or pull it out', [0, 1, 2, 3, 4, 5, 6],
    (lane, on) => ({ lane, in: on }), (n, s) => (n ? s.lanes[n - 1] !== null : s.spool0));
  row('Nozzles in docks', 'Lit: the nozzle is in its dock. Click to take it out or put it back', [1, 2, 3, 4, 5, 6],
    (dock, on) => ({ dock, in: on }), (n, s) => s.docked[n - 1]);
  const boards: [string, string][] = [['chamber', 'Chamber heater'], ['feed', 'Feeder']];
  row('Boards', 'Lit: its cable is in. Klipper looks for them when it starts: restart the firmware after a change', [0, 1],
    (n, on) => ({ board: boards[n][0], in: on }), (n, s) => !!s.boards?.[boards[n][0]], (n) => boards[n][1]);
  let last = '';
  return (s) => {
    const key = JSON.stringify([s.lanes.map((l) => l !== null), s.spool0, s.docked, s.head, s.boards]);
    if (key === last) return;
    last = key;
    for (const { b, on } of buttons) {
      const v = on(s);
      b.disabled = false;
      b.classList.toggle('on', v);
      b.setAttribute('aria-pressed', String(v));
    }
    const n = s.lanes.filter((l) => l !== null).length + (s.spool0 ? 1 : 0);
    card.setStatus(`${n} spool${n === 1 ? '' : 's'}, ${s.head === null ? 'no nozzle on the right head' : `T${s.head} on the right head`}`);
  };
}
