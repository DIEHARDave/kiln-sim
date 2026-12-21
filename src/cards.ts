// The page's right column as cards (after PrintWarden's monitor rows): a
// header with a chevron, an icon and a name that folds the card, its status
// when folded, its own tools on the right. The Cards menu in the top bar
// shows or hides each one. Folded and hidden cards are remembered.
//
// This file may be distributed under the terms of the GNU GPLv3 license.

import type { Transport } from './sim/moonraker';
import type { ConsoleLine } from './sim/printer';

const KEY = 'kiln-sim.cards';

interface CardState { off: string[]; folded: string[] }

function load(): CardState {
  try {
    const s = JSON.parse(localStorage.getItem(KEY) ?? '{}');
    return { off: s.off ?? [], folded: s.folded ?? [] };
  } catch {
    return { off: [], folded: [] };
  }
}

export interface Card {
  root: HTMLElement;
  body: HTMLElement;
  tools: HTMLElement;   // the header's right side
  setStatus(s: string): void;  // shown after the name while folded
}

export class Cards {
  private state = load();
  private menuList: HTMLElement;

  constructor(private host: HTMLElement, menuHost: HTMLElement) {
    const menu = document.createElement('details');
    menu.className = 'cards-menu';
    menu.innerHTML = '<summary title="Which cards the page shows">Cards ▾</summary><div></div>';
    this.menuList = menu.querySelector('div') as HTMLElement;
    menuHost.appendChild(menu);
    document.addEventListener('click', (e) => {
      if (menu.open && !menu.contains(e.target as Node)) menu.open = false;
    });
  }

  private save(): void {
    localStorage.setItem(KEY, JSON.stringify(this.state));
  }

  add(id: string, title: string, icon: string): Card {
    const root = document.createElement('section');
    root.className = 'card';
    root.dataset.card = id;
    root.innerHTML = `<header class="card-head"><span class="card-arr"></span>`
      + `<svg class="card-icon" viewBox="0 0 24 24" aria-hidden="true">${icon}</svg>`
      + `<span class="card-name"></span><span class="card-stat"></span><span class="card-tools"></span></header>`
      + `<div class="card-body"></div>`;
    (root.querySelector('.card-name') as HTMLElement).textContent = title;
    const head = root.querySelector('.card-head') as HTMLElement;
    const tools = root.querySelector('.card-tools') as HTMLElement;
    const stat = root.querySelector('.card-stat') as HTMLElement;
    head.setAttribute('role', 'button');
    head.tabIndex = 0;
    const fold = (on: boolean) => {
      root.classList.toggle('folded', on);
      head.setAttribute('aria-expanded', String(!on));
      this.state.folded = this.state.folded.filter((x) => x !== id).concat(on ? [id] : []);
      this.save();
      window.dispatchEvent(new Event('resize'));
    };
    head.addEventListener('click', (e) => {
      if (tools.contains(e.target as Node)) return;
      fold(!root.classList.contains('folded'));
    });
    head.addEventListener('keydown', (e) => {
      if (e.target !== head || (e.key !== 'Enter' && e.key !== ' ')) return;
      e.preventDefault();
      fold(!root.classList.contains('folded'));
    });
    root.classList.toggle('folded', this.state.folded.includes(id));
    head.setAttribute('aria-expanded', String(!root.classList.contains('folded')));
    root.hidden = this.state.off.includes(id);
    this.host.appendChild(root);

    const item = document.createElement('label');
    item.innerHTML = '<input type="checkbox"> ';
    item.append(title);
    const box = item.querySelector('input') as HTMLInputElement;
    box.checked = !root.hidden;
    box.addEventListener('change', () => {
      root.hidden = !box.checked;
      this.state.off = this.state.off.filter((x) => x !== id).concat(box.checked ? [] : [id]);
      this.save();
      window.dispatchEvent(new Event('resize'));
    });
    this.menuList.appendChild(item);
    return {
      root, tools,
      body: root.querySelector('.card-body') as HTMLElement,
      setStatus: (s) => { stat.textContent = s; },
    };
  }
}

export const ICONS = {
  screen: '<rect x="3" y="4" width="18" height="13" rx="2"/><path d="M8 20h8M12 17v3"/>',
  console: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m7 10 3 2-3 2M12 15h5"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M4.9 19.1 7 17M17 7l2.1-2.1"/>',
  motor: '<circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="2"/><path d="M12 4v4M12 16v4"/>',
  load: '<path d="M4 18a8 8 0 1 1 16 0"/><path d="m12 18 4-6"/>',
};

// klippy's terminal: what it answers (to the page, HelixScreen, a slicer)
// and what the page sends, with a line to send G-code
export function consoleCard(card: Card, transport: Transport): void {
  const list = document.createElement('ol');
  list.className = 'card-console';
  list.setAttribute('aria-live', 'polite');
  const form = document.createElement('form');
  form.className = 'card-console-input';
  form.innerHTML = '<input type="text" spellcheck="false" autocomplete="off" placeholder="G-code, e.g. G28 or PRINT_START" aria-label="G-code to send"><button type="submit">Send</button>';
  const input = form.querySelector('input') as HTMLInputElement;
  const history: string[] = [];
  let at = 0;
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const g = input.value.trim();
    if (!g) return;
    history.push(g);
    at = history.length;
    input.value = '';
    transport.call('printer.gcode.script', { script: g }).catch((err) => add({ time: 0, type: 'error', message: String(err) }));
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowUp' && at > 0) input.value = history[--at];
    else if (e.key === 'ArrowDown' && at < history.length) input.value = history[++at] ?? '';
    else return;
    e.preventDefault();
  });
  const add = (l: ConsoleLine) => {
    const li = document.createElement('li');
    li.className = l.type;
    li.textContent = l.message;
    const end = list.scrollTop + list.clientHeight >= list.scrollHeight - 4;
    list.appendChild(li);
    while (list.children.length > 500) list.firstChild?.remove();
    if (end) list.scrollTop = list.scrollHeight;
    card.setStatus(l.message);
  };
  transport.onConsole(add);
  card.body.append(list, form);
}
