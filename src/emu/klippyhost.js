// Klippy (Pyodide) in lockstep with the emulated board (KilnBoard): the
// devices klippy talks through and the clock it runs on. Plain JS, for
// the page and for Node.
//
// Copyright (C) 2026  Hunter Laux
// This file may be distributed under the terms of the GNU GPLv3 license.

import { ATTENTION } from './kilnboard.js';

const EAGAIN = 6, POLLIN = 1, POLLOUT = 4;
// klippy's clock: the emulated one, from 1000 s (as native klippy's)
const T0 = 1000;

// Several boards run to the host's time together in steps of at most
// this (s): a board's bytes reach klippy within one step
const QUANTUM = 0.002;

/**
 * Set up Pyodide for lockstep klippy on `board`.
 * @param {object} o
 * @param {any} o.py  a loaded Pyodide (cffi and jinja2 loaded)
 * @param {import('./kilnboard.js').KilnBoard} [o.board]  one board, on /dev/kiln
 * @param {{ board: import('./kilnboard.js').KilnBoard, path: string }[]} [o.boards]  several, each
 *   on its device (the printer's MCUs); they run in lockstep together, a quantum at a time
 * @param {Record<string, Uint8Array>} o.files  path -> contents: the klippy tree under /klippy,
 *   /klippy/chelper/c_helper.so, /home/pyodide/greenlet.py, /home/pyodide/kiln_lockstep.py, the config
 * @param {(s: string) => void} [o.onResponse]  klippy's G-code responses
 * @param {(status: Record<string, Record<string, unknown>>) => void} [o.onStatus]  klippy's objects'
 *   status, every 0.25 s of printer time (kiln_lockstep.py)
 * @param {{ update(): void }} [o.world]  the printer around the boards (world.js): its inputs, brought
 *   up to date before each run of the boards
 * @param {(emulated: number) => Promise<void> | void} [o.pace]  called before each run of the board
 *   with the time it will run to (s); may wait (to hold the printer to wall time)
 * @param {(bytes: Uint8Array) => void} [o.onApi]  klippy's API socket out (to Moonraker): given, klippy
 *   gets /dev/kiln-api (kiln_lockstep.py), and the host's apiIn() carries Moonraker's bytes in
 * @param {() => void} [o.onApiReset]  klippy restarted: Moonraker's connection should end
 * @param {(name: string) => Promise<Uint8Array | null>} [o.fetchGcode]  a G-code file from Moonraker's
 *   gcodes folder (null: none); given, klippy fetches a file when a print starts (kiln_lockstep.py)
 */
export async function setupKlippyHost({ py, board, boards, files, onResponse = () => {}, onStatus = () => {}, pace, world, onApi, onApiReset = () => {}, fetchGcode }) {
  boards = boards ?? [{ board, path: '/dev/kiln' }];
  const FS = py.FS;
  for (const [path, data] of Object.entries(files)) {
    FS.mkdirTree(path.slice(0, path.lastIndexOf('/')));
    FS.writeFile(path, data);
  }

  // Each board's UART
  boards.forEach(({ board: bd, path }, i) => {
    let rxq = new Uint8Array(0);
    const fill = () => {
      const more = bd.readTx();
      if (more.length) {
        const q = new Uint8Array(rxq.length + more.length);
        q.set(rxq); q.set(more, rxq.length); rxq = q;
      }
    };
    const uart = FS.makedev(64, 10 + i);
    FS.registerDevice(uart, {
      open() {}, close() {},
      read(stream, buffer, offset, length) {
        fill();
        if (!rxq.length) throw new FS.ErrnoError(EAGAIN);
        const n = Math.min(length, rxq.length);
        buffer.set(rxq.subarray(0, n), offset);
        rxq = rxq.slice(n);
        return n;
      },
      write(stream, buffer, offset, length) {
        const n = bd.writeRx(buffer.subarray(offset, offset + length));
        if (!n && length) throw new FS.ErrnoError(EAGAIN);
        return n;
      },
      poll() { fill(); return POLLOUT | (rxq.length ? POLLIN : 0); },
    });
    FS.mkdev(path, uart);
  });

  // Klippy's G-code terminal
  const gq = [];
  let gbuf = new Uint8Array(0);
  const enc = new TextEncoder(), dec = new TextDecoder();
  let partial = '';
  const tty = FS.makedev(64, 1);
  FS.registerDevice(tty, {
    open() {}, close() {},
    read(stream, buffer, offset, length) {
      if (!gbuf.length && gq.length) gbuf = enc.encode(gq.shift());
      if (!gbuf.length) throw new FS.ErrnoError(EAGAIN);
      const n = Math.min(length, gbuf.length);
      buffer.set(gbuf.subarray(0, n), offset);
      gbuf = gbuf.slice(n);
      return n;
    },
    write(stream, buffer, offset, length) {
      partial += dec.decode(buffer.subarray(offset, offset + length));
      let i;
      while ((i = partial.indexOf('\n')) >= 0) {
        onResponse(partial.slice(0, i));
        partial = partial.slice(i + 1);
      }
      return length;
    },
    poll() { return POLLOUT | (gq.length || gbuf.length ? POLLIN : 0); },
  });
  FS.mkdev('/dev/kiln-gcode', tty);

  // Klippy's API socket, as Moonraker's klippy_uds (helix/bridge.py): the
  // bytes Moonraker sends wait here; null in the queue is the end of one
  // connection (a read of 0 bytes, which ends klippy's client)
  const aq = [];
  if (onApi) {
    const apiDev = FS.makedev(64, 2);
    FS.registerDevice(apiDev, {
      open() {}, close() {},
      read(stream, buffer, offset, length) {
        if (!aq.length) throw new FS.ErrnoError(EAGAIN);
        if (aq[0] === null) { aq.shift(); return 0; }
        const c = aq[0];
        const n = Math.min(length, c.length);
        buffer.set(c.subarray(0, n), offset);
        if (n < c.length) aq[0] = c.subarray(n); else aq.shift();
        return n;
      },
      write(stream, buffer, offset, length) {
        onApi(buffer.slice(offset, offset + length));
        return length;
      },
      poll() { return POLLOUT | (aq.length ? POLLIN : 0); },
    });
    FS.mkdev('/dev/kiln-api', apiDev);
  }

  // The clock: klippy works while the boards are parked. Its time is the
  // earliest of theirs: a board that sends a lot parks soon after each
  // send and would fall further behind every step if the others set the
  // pace; this way the ones ahead wait for it (each run to a time it has
  // passed parks at once), within one step of one another
  const seqs = await Promise.all(boards.map(({ board: bd }) => bd.parked(0)));
  const now = () => Math.min(...boards.map(({ board: bd }) => bd.parkTime())) / 1e9;
  let wake = () => {};
  const host = {
    async parkTime() { return T0 + now(); },
    status(json) { onStatus(JSON.parse(json)); },
    apiReset() { aq.length = 0; onApiReset(); },
    ...(fetchGcode ? {
      // Moonraker's copy of `name` to `path` in klippy's FS; whether there was one
      async fetchGcode(name, path) {
        const data = await fetchGcode(name);
        if (!data) return false;
        FS.mkdirTree(path.slice(0, path.lastIndexOf('/')));
        FS.writeFile(path, data);
        return true;
      },
    } : {}),
    async advance(waketime) {
      const target = waketime - T0;
      for (;;) {
        const step = boards.length > 1 ? Math.min(target, now() + QUANTUM) : target;
        // the pace's wait ends early when G-code comes in
        if (pace) await Promise.race([pace(step), new Promise((r) => { wake = r; })]);
        world?.update(); // the switches, where the head now is
        boards.forEach(({ board: bd }) => bd.resume(step * 1e9));
        for (let i = 0; i < boards.length; i++) seqs[i] = await boards[i].board.parked(seqs[i]);
        if (now() >= target - 1e-9 || boards.some(({ board: bd }) => bd.txPending())) break;
      }
      return T0 + now();
    },
  };
  globalThis.kilnHost = host;
  return {
    /** Queue a line of G-code, as typed at klippy's terminal */
    gcode(line) {
      for (const l of String(line).split('\n')) if (l.trim()) gq.push(l.trim() + '\n');
      boards.forEach(({ board: bd }) => bd.setFlag(ATTENTION, true)); // park soon, so klippy reads it
      wake();
    },
    /** Moonraker's bytes for klippy's API socket; null: its connection ended */
    apiIn(bytes) {
      aq.push(bytes);
      boards.forEach(({ board: bd }) => bd.setFlag(ATTENTION, true)); // park soon, so klippy reads it
      wake();
    },
    /** Run klippy on `config` (a path in Pyodide's FS); resolves when it exits */
    run(config, hostname) {
      const run = py.pyimport('kiln_lockstep').run;
      return run.callPromising(config, hostname ?? null);
    },
  };
}
