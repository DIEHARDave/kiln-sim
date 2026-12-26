// @vitest-environment jsdom
// The Camera card (src/peripherals.ts cameraCard): its picture and the
// switch in its header.
//
// This file may be distributed under the terms of the GNU GPLv3 license.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Cards } from '../src/cards';
import { cameraCard, loadPeripherals } from '../src/peripherals';

let see: (on: boolean) => void;

async function page(printer: string, server = true) {
  document.body.innerHTML = '<div id="menu"></div><div id="cards"></div>';
  const card = new Cards(document.getElementById('cards')!, document.getElementById('menu')!).add('camera', 'Camera', '');
  const setCamera = vi.fn();
  cameraCard(card, loadPeripherals(printer), { printer, setCamera, server: Promise.resolve(server) });
  await Promise.resolve();
  see(true);
  return { card, setCamera, img: card.body.querySelector('img')!, toggle: card.tools.querySelector('button')! };
}

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal('IntersectionObserver', class {
    constructor(cb: (es: { isIntersecting: boolean }[]) => void) { see = (on) => cb([{ isIntersecting: on }]); }
    observe() {}
  });
});
afterEach(() => vi.unstubAllGlobals());

describe('the Camera card', () => {
  it('turns the USB camera on and off, and remembers it', async () => {
    let p = await page('flsunt1');
    expect(p.toggle.getAttribute('aria-checked')).toBe('false');
    expect(p.img.hidden).toBe(true);
    p.toggle.click();
    expect(p.setCamera).toHaveBeenLastCalledWith(true);
    expect(p.img.hidden).toBe(false);
    expect(p.img.getAttribute('src')).toMatch(/^\/kiln-camera\/webcam\/stream/);
    p = await page('flsunt1');
    expect(p.toggle.getAttribute('aria-checked')).toBe('true');
    p.toggle.click();
    expect(p.setCamera).toHaveBeenLastCalledWith(false);
    expect(p.img.hidden).toBe(true);
    expect(p.img.hasAttribute('src')).toBe(false);
  });

  it('switches from the header without folding, and folded', async () => {
    const p = await page('u1');
    expect(p.toggle.getAttribute('aria-checked')).toBe('true'); // built in
    p.toggle.click();
    expect(p.card.root.classList.contains('folded')).toBe(false);
    (p.card.root.querySelector('.card-head') as HTMLElement).click();
    p.toggle.click();
    expect(p.setCamera).toHaveBeenLastCalledWith(true);
    expect(p.card.root.classList.contains('folded')).toBe(true);
  });

  it('holds the stream open only while it is on screen', async () => {
    const p = await page('u1');
    expect(p.img.hasAttribute('src')).toBe(true);
    see(false);
    expect(p.img.hasAttribute('src')).toBe(false);
  });

  it('can\'t be switched without server/', async () => {
    const p = await page('u1', false);
    expect(p.toggle.disabled).toBe(true);
    expect(p.img.hidden).toBe(true);
    expect(p.card.body.textContent).toContain('Needs server/');
  });
});
