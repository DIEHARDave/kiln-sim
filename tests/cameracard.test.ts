// @vitest-environment jsdom
// The Camera card (src/peripherals.ts cameraCard): its picture and the
// switch in its header.
//
// This file may be distributed under the terms of the GNU GPLv3 license.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Cards } from '../src/cards';
import { cameraCard, loadPeripherals, type CameraPlace } from '../src/peripherals';

let see: (on: boolean) => void;
let seers: ((on: boolean) => void)[] = [];

async function page(printer: string, place: CameraPlace = 'server') {
  seers = [];
  document.body.innerHTML = '<div id="menu"></div><div id="cards"></div>';
  const card = new Cards(document.getElementById('cards')!, document.getElementById('menu')!).add('camera', 'Camera', '');
  const setCamera = vi.fn();
  const draw = vi.fn();
  const show = cameraCard(card, { setCamera, draw, place: Promise.resolve(place) });
  show(printer, loadPeripherals(printer));
  see = (on) => seers.forEach((f) => f(on));
  await Promise.resolve();
  see(true);
  return { card, setCamera, draw, show, canvas: card.body.querySelector('canvas')!, img: card.body.querySelector('img')!, toggle: card.tools.querySelector('button')! };
}

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal('IntersectionObserver', class {
    constructor(cb: (es: { isIntersecting: boolean }[]) => void) { seers.push((on) => cb([{ isIntersecting: on }])); }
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

  it('draws the picture itself where the printer doesn\'t serve it', async () => {
    vi.useFakeTimers();
    const p = await page('m1d', 'page');
    expect(p.draw).not.toHaveBeenCalled();
    p.toggle.click();
    expect(p.setCamera).not.toHaveBeenCalled(); // no server to tell
    expect([p.canvas.hidden, p.img.hidden]).toEqual([false, true]);
    vi.advanceTimersByTime(1000);
    const drawn = p.draw.mock.calls.length;
    expect(drawn).toBeGreaterThan(3);
    see(false); // folded or scrolled away
    vi.advanceTimersByTime(1000);
    expect(p.draw.mock.calls.length).toBe(drawn);
    see(true);
    p.toggle.click();
    const after = p.draw.mock.calls.length;
    vi.advanceTimersByTime(1000);
    expect(p.draw.mock.calls.length).toBe(after);
    expect(p.canvas.hidden).toBe(true);
    vi.useRealTimers();
  });

  it('follows the page to another printer, each with its own switch', async () => {
    const p = await page('ad5x', 'page');
    p.toggle.click();
    p.show('creator5pro', loadPeripherals('creator5pro'));
    expect(p.toggle.getAttribute('aria-checked')).toBe('false');
    p.show('ad5x', loadPeripherals('ad5x'));
    expect(p.toggle.getAttribute('aria-checked')).toBe('true');
  });

  it('has no picture while the printer is off', async () => {
    const p = await page('u1', 'off');
    expect([p.canvas.hidden, p.img.hidden]).toEqual([true, true]);
    expect(p.card.body.textContent).toContain('The printer is off');
  });
});
