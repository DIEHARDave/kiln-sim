// The printer on its maker's own firmware (OS build: Stock firmware): the
// stock host (server/stock/) runs the maker's system on its QEMU board,
// with the maker's Klipper and Moonraker, on the emulated mainboard with
// the maker's MCU firmware. The tab runs no board and no klippy of its
// own: the sim screen, the console and the 3D view follow that Moonraker
// over its websocket (/stock-moonraker/ on the page's server), as a
// client on the LAN would.
//
// This file may be distributed under the terms of the GNU GPLv3 license.

import type { KlippyTransport } from './emuprinter';
import type { EmulatedDelta } from './emudelta';
import type { Status } from '../sim/moonraker';

const STOCK_BASE = '/stock-moonraker/';
// what the page shows: the panel's objects and the head's live position
const OBJECTS = {
  webhooks: null, print_stats: null, virtual_sdcard: null, display_status: null,
  toolhead: null, gcode_move: null, motion_report: null,
  extruder: null, heater_bed: null, fan: null, idle_timeout: null,
};

export interface StockLink {
  /** Moonraker's websocket is open and klippy ready */
  ready: () => boolean;
  /** a line for the console about the link (connecting, lost) */
  stage: () => string;
}

export interface FollowOptions {
  /** the Moonraker's path on the page's server (default: the stock host's) */
  base?: string;
  /** what the console calls it */
  label?: string;
  /** where it runs, for the console when it's connected */
  where?: string;
  /** more of its objects to follow */
  objects?: string[];
}

/** Follow the stock host's Moonraker (or `base`'s: the boards on the
 * server, server/native/): its status into the transport and the view,
 * G-code and files from the page to it */
export function connectStock(klippy: KlippyTransport, delta: EmulatedDelta | null,
                             { base = STOCK_BASE, label = 'the stock firmware',
                               where = 'its own Moonraker, on the stock host',
                               objects = [] }: FollowOptions = {}): StockLink {
  const BASE = base;
  const wanted = { ...OBJECTS, ...Object.fromEntries(objects.map((o) => [o, null])) };
  const Label = label[0].toUpperCase() + label.slice(1);
  let ws: WebSocket | null = null;
  let id = 0;
  let stage = `Connecting to ${label}…`;
  let ready = false;
  const pending = new Map<number, (r: { result?: unknown; error?: { message: string } }) => void>();
  const rpc = (method: string, params: Record<string, unknown> = {}) => new Promise<unknown>((res, rej) => {
    if (ws?.readyState !== WebSocket.OPEN) { rej(new Error(`${label} is not connected`)); return; }
    const n = ++id;
    pending.set(n, (r) => (r.error ? rej(new Error(r.error.message)) : res(r.result)));
    ws.send(JSON.stringify({ jsonrpc: '2.0', method, params, id: n }));
  });
  const status = (st: Status) => {
    klippy.push(st);
    delta?.applyStatus(st);
    const live = st.motion_report?.live_position as number[] | undefined;
    if (live && delta) delta.follow([live[0], live[1], live[2], live[3]], performance.now() / 1000);
    // the tool on the carriage (a toolchanger's: the U1's extruder, extruder1-3)
    const ex = st.toolhead?.extruder;
    if (typeof ex === 'string' && delta && /^extruder\d*$/.test(ex)) delta.activeTool = ex === 'extruder' ? 0 : Number(ex.slice(8)) || 0;
    const wh = st.webhooks?.state;
    if (wh) {
      ready = wh === 'ready';
      if (!ready) klippy.console(`Klipper: ${String(st.webhooks?.state_message ?? wh)}`, 'response');
    }
  };
  const open = () => {
    const url = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${BASE}websocket`;
    ws = new WebSocket(url);
    ws.onopen = async () => {
      stage = '';
      try {
        await rpc('server.connection.identify', { client_name: 'kiln-sim', version: '1', type: 'web', url: location.href });
        const r = await rpc('printer.objects.subscribe', { objects: wanted }) as { status: Status };
        status(r.status);
        klippy.console(`Connected to ${label} (${where})`, 'response');
      } catch (e) {
        // klippy not up yet: Moonraker says so with notify_klippy_ready
        klippy.console(`${Label}: ${String((e as Error).message)}`, 'response');
      }
    };
    ws.onmessage = (m) => {
      const msg = JSON.parse(String(m.data));
      if (msg.id !== undefined) { pending.get(msg.id)?.(msg); pending.delete(msg.id); return; }
      switch (msg.method) {
        case 'notify_status_update': status(msg.params[0]); break;
        case 'notify_gcode_response': {
          const line = String(msg.params[0]);
          klippy.console(line, line.startsWith('!!') ? 'error' : 'response');
          break;
        }
        case 'notify_klippy_ready':
          void rpc('printer.objects.subscribe', { objects: wanted }).then((r) => status((r as { status: Status }).status), () => undefined);
          break;
        case 'notify_klippy_shutdown':
        case 'notify_klippy_disconnected':
          ready = false;
          break;
      }
    };
    ws.onclose = () => {
      ready = false;
      stage = `${Label} is not answering (${where}: down or restarting): trying again`;
      for (const cb of pending.values()) cb({ error: { message: 'connection closed' } });
      pending.clear();
      setTimeout(open, 3000);
    };
  };
  open();
  klippy.connect(
    (gcode) => { void rpc('printer.gcode.script', { script: gcode }).catch((e) => klippy.console(`!! ${String((e as Error).message)}`, 'error')); },
    (name, text) => {
      const form = new FormData();
      form.append('file', new Blob([text], { type: 'text/plain' }), name);
      void fetch(`${BASE}server/files/upload`, { method: 'POST', body: form })
        .catch((e) => klippy.console(`!! upload ${name}: ${String(e)}`, 'error'));
    },
  );
  return { ready: () => ready, stage: () => stage };
}
