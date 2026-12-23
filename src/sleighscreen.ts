// Sleigh the Demons (the Kiln OS plugin "sleigh", kilnos-labs/kiln-sleigh)
// on the Screen card: while its game runs, the game has the printer's
// screen, as on the AD5X, where the plugin's root helper stops HelixScreen
// and lends the game the framebuffer and the touch panel. Here the helper
// is server/sleighd_sim.py: this asks it whether a game runs (GET
// /kiln-sleigh/state), shows the game's picture over the screen (the
// game's own screen stream, /kiln-sleigh/game/ws-screen: changed lines in
// RGB565, as its web/screen.html reads them) and sends touches back (POST
// /kiln-sleigh/touch, which the helper writes to the game's touch input as
// the panel's events). HelixScreen keeps running underneath and is back
// when the game ends.
//
// This file may be distributed under the terms of the GNU GPLv3 license.

const W = 800, H = 480; // the game's screen (sl_screen.c)
type State = 'idle' | 'starting' | 'running' | 'restoring';

export interface SleighScreen {
  /** whether the game has the screen now */
  readonly active: boolean;
}

/** Watch for the game; over `bezel` while it runs. `onChange` when it
 * takes the screen or gives it back. */
export function sleighScreen(bezel: HTMLElement, onChange: (active: boolean) => void): SleighScreen {
  let canvas: HTMLCanvasElement | null = null;
  let ws: WebSocket | null = null;
  let active = false;
  const lut = new Uint32Array(65536);
  for (let i = 0; i < 65536; i++) {
    const r = i >> 11, g = (i >> 5) & 63, b = i & 31;
    lut[i] = 0xff000000 | ((b << 3) | (b >> 2)) << 16 | ((g << 2) | (g >> 4)) << 8 | ((r << 3) | (r >> 2));
  }

  function show(): void {
    if (canvas) return;
    const c = document.createElement('canvas');
    c.className = 'sleigh-screen';
    c.width = W;
    c.height = H;
    c.title = 'Sleigh the Demons (the game has the printer\'s screen)';
    bezel.appendChild(c);
    canvas = c;
    const g = c.getContext('2d', { alpha: false })!;
    const img = g.createImageData(W, H);
    const px = new Uint32Array(img.data.buffer);
    g.fillStyle = '#000';
    g.fillRect(0, 0, W, H);

    const open = () => {
      if (!canvas) return;
      const w = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/kiln-sleigh/game/ws-screen`);
      w.binaryType = 'arraybuffer';
      w.onmessage = (e) => {
        const b = new Uint8Array(e.data as ArrayBuffer), n = b.length;
        if (b[0] !== 76) return; // 'L': lines
        let lo = H, hi = 0;
        for (let i = 4; i < n; i += 4 + 2 * W) {
          const y = b[i] | (b[i + 1] << 8), rep = b[i + 2];
          const o = y * W;
          for (let x = 0, q = i + 4; x < W; x++, q += 2) px[o + x] = lut[b[q] | (b[q + 1] << 8)];
          for (let k = 1; k < rep; k++) px.copyWithin(o + k * W, o, o + W);
          lo = Math.min(lo, y);
          hi = Math.max(hi, y + rep);
        }
        if (hi > lo) g.putImageData(img, 0, 0, 0, lo, W, hi - lo);
        w.send(new Uint8Array([97])); // 'a': drawn, the next one
      };
      w.onclose = () => { if (ws === w) { ws = null; setTimeout(open, 1000); } };
      ws = w;
    };
    open();

    // touches: the panel's press, drag and release, in screen pixels
    let down = false;
    let lastMove = 0;
    const at = (e: PointerEvent) => {
      const r = c.getBoundingClientRect();
      return { x: Math.round(((e.clientX - r.left) / r.width) * W), y: Math.round(((e.clientY - r.top) / r.height) * H) };
    };
    const send = (ev: Record<string, unknown>) => {
      void fetch('/kiln-sleigh/touch', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(ev) })
        .catch(() => undefined);
    };
    c.addEventListener('pointerdown', (e) => {
      c.setPointerCapture(e.pointerId);
      down = true;
      send({ ...at(e), down: true });
    });
    c.addEventListener('pointermove', (e) => {
      if (!down || performance.now() - lastMove < 33) return;
      lastMove = performance.now();
      send({ ...at(e), down: true, edge: false });
    });
    const up = (e: PointerEvent) => {
      if (!down) return;
      down = false;
      send({ ...at(e), down: false });
    };
    c.addEventListener('pointerup', up);
    c.addEventListener('pointercancel', up);
  }

  function hide(): void {
    const w = ws;
    ws = null;
    w?.close();
    canvas?.remove();
    canvas = null;
  }

  const poll = async () => {
    let s: State = 'idle';
    try {
      const r = await fetch('/kiln-sleigh/state', { cache: 'no-store' });
      if (r.ok) s = ((await r.json()) as { state: State }).state;
    } catch { /* the server isn't there: no game */ }
    const now = s === 'starting' || s === 'running';
    if (now !== active) {
      active = now;
      if (now) show(); else hide();
      onChange(now);
    }
  };
  void poll();
  setInterval(() => { if (!document.hidden) void poll(); }, 1000);
  return { get active() { return active; } };
}
