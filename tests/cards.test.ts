// @vitest-environment jsdom
// The page's cards (src/cards.ts): folded, hidden and in order, remembered,
// also when what was saved is unreadable or nothing can be saved.
//
// This file may be distributed under the terms of the GNU GPLv3 license.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Cards } from '../src/cards';

const KEY = 'kiln-sim.cards';
const NAMES = ['screen', 'console', 'tests'];

function page() {
  document.body.innerHTML = '<div id="menu"></div><div id="cards"></div>';
  const host = document.getElementById('cards')!;
  const cards = new Cards(host, document.getElementById('menu')!);
  const made = NAMES.map((n) => cards.add(n, n, ''));
  const order = () => [...host.children].map((c) => c as HTMLElement)
    .sort((a, b) => Number(a.style.order) - Number(b.style.order)).map((c) => c.dataset.card);
  const box = (i: number) => document.querySelectorAll<HTMLInputElement>('.cards-menu input')[i];
  const head = (i: number) => made[i].root.querySelector('.card-head') as HTMLElement;
  const grip = (i: number) => made[i].root.querySelector('.card-grip') as HTMLElement;
  return { made, order, box, head, grip };
}

beforeEach(() => localStorage.clear());
afterEach(() => vi.unstubAllGlobals());

describe('the cards', () => {
  it('come up open, shown and in the order added', () => {
    const p = page();
    expect(p.order()).toEqual(NAMES);
    for (const c of p.made) {
      expect(c.root.hidden).toBe(false);
      expect(c.root.classList.contains('folded')).toBe(false);
    }
  });

  it('remember what was folded, hidden and moved', () => {
    let p = page();
    p.head(0).click();
    p.box(1).click();
    p.grip(2).dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
    p = page();
    expect(p.made[0].root.classList.contains('folded')).toBe(true);
    expect(p.head(0).getAttribute('aria-expanded')).toBe('false');
    expect(p.made[1].root.hidden).toBe(true);
    expect(p.box(1).checked).toBe(false);
    expect(p.order()).toEqual(['tests', 'screen', 'console']); // past the hidden one
  });

  it('put a card the saved order does not know last', () => {
    localStorage.setItem(KEY, JSON.stringify({ order: ['tests', 'gone', 'screen'] }));
    expect(page().order()).toEqual(['tests', 'screen', 'console']);
  });

  it('start afresh from an unreadable state', () => {
    localStorage.setItem(KEY, 'not json');
    expect(page().order()).toEqual(NAMES);
  });

  it('work where nothing can be saved', () => {
    vi.stubGlobal('localStorage', new Proxy({}, { get: () => { throw new DOMException('blocked', 'SecurityError'); } }));
    const p = page();
    p.head(0).click();
    expect(p.made[0].root.classList.contains('folded')).toBe(true);
  });
});
