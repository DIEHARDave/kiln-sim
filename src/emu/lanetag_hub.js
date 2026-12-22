// SPDX-License-Identifier: GPL-3.0-or-later
// A LaneTag Hub on the printer's USB (lanetag-hub, the firmware that turns
// two to four Flashforge IFS units into one IFS with 4 x n channels), with
// its IFS units behind it: the Peripherals card's hub.
//
// The hub is the firmware's own multiplexer core (lanetag-hub src/mux.cpp,
// built to public/hub/lanetag-hub.wasm by hub/build.sh): F-command routing,
// the merged F13, the background F13 cache are the code the boards run.
// The IFS units are a model, after lanetag-hub's test/native/fake_ifs.py
// (itself after Kiln OS docs/ifs-protocol.md): enough to drive ifs.py
// through selects, loads, unloads, stops and ejects, not a byte-exact copy
// of the stock firmware. Each lane also has its strand's tip (mm from where
// the lane rests to the toolhead's filament sensor): feeds and pulls move
// it, and so does the extruder once the strand is in its gears (extrude():
// the printer's E moves), and the hub reports when a tip reaches the
// sensor (onHead), so the printer's own runout switch sees the load arrive
// and an unload clear.
//
// Time is the emulated printer's (clock(): seconds), as klippy's is.
//
// This file may be distributed under the terms of the GNU GPLv3 license.

const EAGAIN = 6, EIO = 29, POLLIN = 1, POLLOUT = 4, POLLERR = 8;

export const STATE_READY = 5, STATE_FAULT = 0x7f;
const STRIDE = 11, FEEDING = 10, RELEASING = 12, EXITING = 14;
// the extruder's gears hold a strand this far before the sensor and on
// (the T1's switch sits just past its gears)
const GRIP_MM = 20;
// past the nozzle a strand melts: a tip reaches at most this far past the
// sensor (the T1's: AFC's tool_stn)
const NOZZLE_MM = 72;

/** One Flashforge IFS (4 channels), after lanetag-hub's fake_ifs.py */
export class IfsUnit {
  /**
   * @param {() => number} clock seconds
   * @param {{loaded?: number, speed?: number}} [o] loaded: bit n = channel
   *   n+1 has a spool; speed: moves run this many times faster
   */
  constructor(clock, o = {}) {
    this.clock = clock;
    this.speed = o.speed ?? 1;
    this.maxTip = o.maxTip ?? Infinity; // the nozzle, mm past the rest
    this.present = true; // powered and on the bus
    this.state = STATE_READY;
    this.chan = 0;
    this.silk = o.loaded ?? 0; // bit n = channel n+1 has filament
    this.insert = 0; // new-spool flags (F22/F23)
    this.stall = 0;
    this.busyUntil = 0;
    this.after = null; // what happens when the move ends
    this.tip = [0, 0, 0, 0]; // each strand's tip, mm past its rest
    this.move = null; // {ch, mmPerS, t0, tip0, len}
    this.irun = { 1: 16, 2: 16 };
  }

  /** A strand's tip now (mm past its rest) */
  tipAt(ch) {
    const m = this.move;
    if (!m || m.ch !== ch) return this.tip[ch - 1];
    const t = Math.min(this.clock(), m.t0 + Math.abs(m.len / m.mmPerS));
    return Math.min(this.maxTip, Math.max(0, m.tip0 + m.mmPerS * (t - m.t0)));
  }

  /** The extruder moved a strand: its tip by mm (+ in, - out) */
  shift(ch, mm) {
    this.tip[ch - 1] = Math.min(this.maxTip, Math.max(0, this.tip[ch - 1] + mm));
  }

  _stopMove() {
    const m = this.move;
    if (!m) return;
    this.tip[m.ch - 1] = this.tipAt(m.ch);
    this.move = null;
  }

  _startMove(state, seconds, after = null) {
    this._stopMove();
    this.state = state;
    this.busyUntil = this.clock() + seconds / this.speed;
    this.after = after;
  }

  tick() {
    if (this.state !== STATE_READY && this.state !== STATE_FAULT && this.clock() >= this.busyUntil) {
      this._stopMove();
      const after = this.after;
      this.after = null;
      this.state = STATE_READY;
      if (after) after();
    }
  }

  // The card's controls
  insertSpool(ch) { this.silk |= 1 << (ch - 1); this.insert |= 1 << (ch - 1); }
  removeSpool(ch) {
    if (this.move?.ch === ch) this._stopMove();
    this.silk &= ~(1 << (ch - 1));
    this.tip[ch - 1] = 0;
  }
  loaded(ch) { return !!(this.silk >> (ch - 1) & 1); }

  /** One command line: its reply (no line ending), or null (silent) */
  handle(line) {
    this.tick();
    const m = /F(\d+)/.exec(line);
    if (!m) return null;
    const f = +m[1];
    const p = {};
    for (const [, k, v] of line.matchAll(/\b([CLSTID])(-?\d+(?:\.\d+)?)/g)) p[k] = +v;
    return this._handle(f, Math.trunc(p.C ?? 0), p);
  }

  _status() {
    return `F13 ok. FFS_state: ${this.state} silk_state: ${this.silk} chan: ${this.chan} `
      + `ffs_channels_insert: ${this.insert} stall_state: ${this.stall} `
      + 'jinsi_GCONF: 000001c0 qiehuan_GCONF: 000001c0';
  }

  _handle(f, c, p) {
    switch (f) {
      case 13: return this._status();
      case 19: return 'F19 ok. four color. version: 3.0.7';
      case 20: return 'F20 ok.';
      case 21: {
        const s = [0, 1, 2, 3].map(i => (this.silk >> i & 1 ? 3800 : 200));
        return `F21 ok.\r\n silk: ${s.join(' ')} \r\n stall: 0 0 0 0`;
      }
      case 22: return `F22 ok. ffs_channels_insert: ${this.insert}`;
      case 14: return `F14 ok. stall: ${[0, 1, 2, 3].map(i => this.stall >> i & 1).join(' ')}`;
      case 15:
        this._stopMove();
        this.state = STATE_READY; this.stall = 0; this.after = null;
        return 'F15 ok.';
      case 18: this._startMove(1, 0.3); return 'F18 ok';
      case 24:
        if (!(c >= 1 && c <= 4)) return 'F24 ok. no chan.';
        this.chan = c; this._startMove(1, 0.5);
        return `F24 ok. chan ${c}.`;
      case 23:
        if (!(c >= 1 && c <= 4)) return 'F23 ok. no chan.';
        this.insert &= ~(1 << (c - 1));
        return `F23 ok. chan ${c}.`;
      case 42: {
        const t = Math.trunc(p.T ?? 0), i = Math.trunc(p.I ?? 0);
        this.irun[t] = Math.max(0, Math.min(31, i));
        return `F42 ok.stepper_motor: ${t} stepper_motor_irun: ${this.irun[t] ?? 0}`;
      }
      case 112:
        if (this.state === STATE_FAULT) return 'F112 ok. error.';
        this._stopMove();
        this.state = STATE_READY; this.after = null;
        return 'F112 ok. yes.';
      case 10: case 11: case 39: {
        const ch = c || this.chan;
        if (this.state !== STATE_READY) return `F${f} ok. FFS not ready.`;
        if (!ch) return `F${f} ok. No channel selected.`;
        if (!(ch >= 1 && ch <= 4)) return `F${f} ok. FFS channel not exist.`;
        if (f === 39) {
          this._startMove(RELEASING + STRIDE * (ch - 1), 0.3);
          return `F39 ok. FFS channel ${ch} release.`;
        }
        const len = Math.abs(p.L ?? 100);
        const mmPerMin = p.S || 600;
        const seconds = len / mmPerMin * 60;
        const mmPerS = mmPerMin / 60 * this.speed * (f === 10 ? 1 : -1);
        if (f === 10) {
          this._startMove(FEEDING + STRIDE * (ch - 1), seconds);
          // an empty lane turns its gears with nothing in them
          if (this.loaded(ch)) this.move = { ch, mmPerS, t0: this.clock(), tip0: this.tip[ch - 1], len };
          return `F10 ok. FFS channel ${ch} feeding.`;
        }
        // a long pull takes the strand out of the IFS (an eject)
        const after = len >= 500 ? () => this.removeSpool(ch) : null;
        this._startMove(EXITING + STRIDE * (ch - 1), seconds, after);
        if (this.loaded(ch)) this.move = { ch, mmPerS, t0: this.clock(), tip0: this.tip[ch - 1], len };
        return `F11 ok. FFS channel ${ch} exiting.`;
      }
      default: return null;
    }
  }
}

/**
 * The hub at `path` (made when plugged in, gone when not) with `units` IFS
 * units behind it.
 * @param {any} FS Pyodide's FS
 * @param {WebAssembly.Module} wasm public/hub/lanetag-hub.wasm
 * @param {{units?: number, clock: () => number, headMm?: number,
 *   nozzleMm?: number, onHead?: (present: boolean) => void, loaded?: number[],
 *   speed?: number}} o
 *   headMm: a lane's rest to the toolhead sensor; nozzleMm: the sensor to
 *   the nozzle; loaded: each unit's spools
 */
export function addLanetagHub(FS, path, minor, wasm, o) {
  const n = o.units ?? 2;
  const clock = o.clock;
  const headMm = o.headMm ?? 600;
  const maxTip = headMm + (o.nozzleMm ?? NOZZLE_MM);
  const units = Array.from({ length: n }, (_, i) => new IfsUnit(clock, { loaded: o.loaded?.[i] ?? 0, speed: o.speed, maxTip }));
  const enc = new TextEncoder(), dec = new TextDecoder();
  let mem = null;
  const inst = new WebAssembly.Instance(wasm, {
    env: {
      emscripten_notify_memory_growth() { mem = null; },
      unit_transact(unit, cmd, len, out, cap) {
        const u = units[unit];
        if (!u || !u.present) return 0;
        const reply = u.handle(dec.decode(heap().subarray(cmd, cmd + len)));
        if (reply == null) return 0;
        const b = enc.encode(reply).subarray(0, cap);
        heap().set(b, out);
        return b.length;
      },
    },
  });
  const x = inst.exports;
  const heap = () => (mem ??= new Uint8Array(x.memory.buffer));
  x._initialize?.();
  x.hub_init(n);

  let plugged = false;
  let gone = false;
  let rx = ''; // a host line coming in
  let tx = []; // to klippy
  let head = false;

  const refresh = () => {
    for (const u of units) u.tick();
    x.hub_refresh(Math.floor(clock() * 1000) >>> 0);
    const now = units.some(u => u.present && [1, 2, 3, 4].some(ch => u.tipAt(ch) >= headMm));
    if (now !== head) { head = now; o.onHead?.(now); }
  };
  const line = (l) => {
    const b = enc.encode(l.replace(/\r$/, ''));
    heap().set(b.subarray(0, 2048), x.hub_in());
    const k = x.hub_handle(Math.min(b.length, 2048));
    if (k > 0) {
      const reply = heap().slice(x.hub_out(), x.hub_out() + k);
      tx.push(...reply, 13, 10);
    }
  };

  const dev = FS.makedev(64, minor);
  FS.registerDevice(dev, {
    open(stream) { stream.hubGone = false; },
    close() {},
    read(stream, buffer, offset, length) {
      if (stream.hubGone || gone) throw new FS.ErrnoError(EIO);
      refresh();
      if (!tx.length) throw new FS.ErrnoError(EAGAIN);
      const k = Math.min(length, tx.length);
      buffer.set(tx.slice(0, k), offset);
      tx = tx.slice(k);
      return k;
    },
    write(stream, buffer, offset, length) {
      if (gone) throw new FS.ErrnoError(EIO);
      refresh();
      for (const v of buffer.subarray(offset, offset + length)) {
        const ch = String.fromCharCode(v & 0xff);
        if (ch === '\n') { line(rx); rx = ''; } else rx += ch;
      }
      return length;
    },
    poll() {
      if (gone) return POLLIN | POLLERR;
      refresh();
      return POLLOUT | (tx.length ? POLLIN : 0);
    },
  });

  return {
    units,
    headMm,
    /** Plug the hub in (its device appears) or pull it */
    plug(on) {
      if (on === plugged) return;
      plugged = on;
      if (on) {
        gone = false; rx = ''; tx = [];
        x.hub_init(n); // a fresh start, as a hub's at power-up
        FS.mkdirTree(path.slice(0, path.lastIndexOf('/')));
        FS.mkdev(path, dev);
      } else {
        gone = true;
        try { FS.unlink(path); } catch { /* not there */ }
      }
    },
    get plugged() { return plugged; },
    get head() { return head; },
    refresh,
    /** The extruder moved mm (E, + in): the strand in its gears follows */
    extrude(mm) {
      if (!mm) return;
      let best = null;
      for (const u of units) {
        for (let ch = 1; ch <= 4; ch++) {
          const tip = u.tipAt(ch);
          // a lane its IFS is moving goes with the IFS (feeder and
          // extruder push together in a flush, pull together in an unload)
          if (u.move?.ch === ch) continue;
          if (u.loaded(ch) && tip >= headMm - GRIP_MM && (!best || tip > best.tip)) best = { u, ch, tip };
        }
      }
      if (!best) return;
      // a retract lets go of the strand where it leaves the gears
      best.u.shift(best.ch, Math.max(mm, headMm - GRIP_MM - best.tip));
      refresh();
    },
    /** Each lane: what the card shows */
    lanes() {
      return units.flatMap((u, i) => [1, 2, 3, 4].map(ch => ({
        lane: i * 4 + ch, unit: i + 1, present: u.present, loaded: u.loaded(ch),
        tip: Math.round(u.tipAt(ch)), state: u.state, chan: u.chan,
      })));
    },
    /** A spool in or out of lane (1-based, across the units) */
    setSpool(lane, on) {
      const u = units[Math.floor((lane - 1) / 4)];
      if (!u) return;
      const ch = (lane - 1) % 4 + 1;
      if (on && !u.loaded(ch)) u.insertSpool(ch);
      else if (!on && u.loaded(ch)) u.removeSpool(ch);
    },
    /** An IFS unit powered (on the bus) or not */
    setUnit(unit, on) { const u = units[unit - 1]; if (u) u.present = on; },
  };
}
