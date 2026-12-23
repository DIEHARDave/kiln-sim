// Sleigh the Demons on the printer's touchscreen in Christmas week: the game
// (sleigh/README.md) in a frame over the screen. It starts by itself; the
// printer's own screen comes when the game ends or the visitor leaves it.
//
// Copyright (C) 2026  Hunter Laux
// This file may be distributed under the terms of the GNU GPLv3 license.

const GAME = 'https://github.com/kilnos-labs/kiln-sleigh';

export interface SleighOptions {
  /** The touchscreen's box, 800x480 */
  host: HTMLElement;
  /** The line under the screen; the game's own line stands there meanwhile */
  note: HTMLElement | null;
  /** The game is over (or didn't start): the printer's screen, now */
  onEnd: (failed: boolean) => void;
}

/** Puts the game on the screen; the returned function ends it */
export function showSleigh({ host, note, onEnd }: SleighOptions): () => void {
  const under = ([...host.children] as HTMLElement[]).map((el) => [el, el.style.display] as const);
  for (const [el] of under) el.style.display = 'none';
  const frame = document.createElement('iframe');
  frame.className = 'sleigh-screen';
  frame.title = 'Sleigh the Demons, a Christmas snowball fight';
  frame.allow = 'autoplay';
  frame.src = `${import.meta.env.BASE_URL}sleigh/index.html`;
  host.append(frame);

  const bar = document.createElement('div');
  bar.className = 'sleigh-bar';
  const how = document.createElement('p');
  how.append('Merry Christmas! Click the screen for a snowball fight: arrows walk, Ctrl throws, Space opens doors, Enter chooses. ');
  const about = document.createElement('a');
  about.href = GAME;
  about.target = '_blank';
  about.rel = 'noopener';
  about.textContent = 'Sleigh the Demons';
  const licenses = document.createElement('a');
  licenses.href = `${import.meta.env.BASE_URL}sleigh/CREDITS.md`;
  licenses.target = '_blank';
  licenses.textContent = '(credits and licenses)';
  how.append(about, ' is a Kiln OS plugin for the AD5X by djvalic ', licenses, '.');
  const button = (text: string, run: () => void) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = text;
    b.addEventListener('click', run);
    bar.append(b);
    return b;
  };
  bar.append(how);
  let on = true;
  const sound = button('Sound off', () => {
    on = !on;
    frame.contentWindow?.postMessage({ sleigh: 'mute', on }, location.origin);
    sound.textContent = on ? 'Sound off' : 'Sound on';
  });
  button("Show the printer's screen", () => end(false));
  if (note) { note.style.display = 'none'; note.after(bar); } else host.closest('.screen-col')?.append(bar);

  let over = false;
  function end(failed: boolean): void {
    if (over) return;
    over = true;
    removeEventListener('message', onMessage);
    frame.remove(); // and with it everything the game used
    bar.remove();
    if (note) note.style.display = '';
    for (const [el, display] of under) el.style.display = display;
    onEnd(failed);
  }
  function onMessage(e: MessageEvent): void {
    if (e.source !== frame.contentWindow || e.origin !== location.origin) return;
    const what = (e.data as { sleigh?: string } | null)?.sleigh;
    if (what === 'ended') end(false);
    else if (what === 'failed') end(true);
  }
  addEventListener('message', onMessage);
  return () => end(false);
}
