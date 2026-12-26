// SPDX-License-Identifier: GPL-3.0-or-later
// The Flashforge AD5X's IFS on its own port (/dev/ad5x-ifs, the printer's
// ttyS4 in Kiln OS ifs.cfg), running Flashforge's firmware, as Kiln OS
// drives it by default: ifs.py's serial mode, one line per F-command. The
// unit is a model, after Kiln OS docs/ad5x/ifs-protocol.md: enough to
// drive ifs.py through selects, loads, unloads, stops and ejects, not a
// byte-exact copy of the stock firmware.
//
// Each channel's strand has its tip (mm from where it rests to the head's
// filament sensor, HEAD_MM): feeds and pulls move it, and so does the
// extruder once the strand is in its gears (extrude()). When its spool runs
// out the channel reads empty at once, while the strand's end is still in
// the tube: the extruder pulls it on, and the head's sensor reads empty only
// when that end has passed it. onHead tells when there is a strand at the
// head sensor or no longer: the AD5X's sensor is an ADC on the toolhead
// board ([temperature_sensor filamentValue] on PA3), read as filament
// present below 0.30 of full scale (ifs.cfg).
//
// Time is the emulated printer's (clock(): seconds), as klippy's is.
//
// This file may be distributed under the terms of the GNU GPLv3 license.

const EAGAIN = 6, POLLIN = 1, POLLOUT = 4;
export const STATE_READY = 5, STATE_HOMING = 0x7e, STATE_FAULT = 0x7f;
const STRIDE = 11, FEEDING = 10, RELEASING = 12, EXITING = 14;
// the AD5X: the IFS's outlets to the head sensor through the tube (assumed
// 700 mm: ifs.cfg loads up to load_length 1000 and stops at the sensor);
// the sensor to the nozzle, about ifs.cfg's push_length 90
const HEAD_MM = 700, NOZZLE_MM = 90;
// the extruder's gears hold a strand this far before the sensor and on
const GRIP_MM = 20;
// the blade, this far past the head's sensor: what is past it stays in
// the nozzle, the strand ends here (within stock's 60 mm unload pull)
const CUT_MM = 25;
// a strand's end: it leaves the channel's filament sensor this far before
// the IFS's gears, and the extruder's gears this far past the head's sensor
// (both assumed)
const INLET_MM = 30, GEARS_MM = 30;
// a jammed strand: the feeder turns this long before the IFS calls it a stall
const JAM_S = 0.5;
/** What can be wrong with it (setFault): a channel's strand jams, or the
 * switch between the channels doesn't find its home */
export const IFS_FAULTS = ['jam1', 'jam2', 'jam3', 'jam4', 'home'];

/** The IFS: four channels, one command at a time */
export class IfsUnit {
  /**
   * @param {() => number} clock seconds
   * @param {{loaded?: number, maxTip?: number, headMm?: number}} [o] loaded: bit n = channel
   *   n+1 has a spool; maxTip: as far as a strand goes, headMm: where the
   *   head's sensor is, mm past its rest
   */
  constructor(clock, o = {}) {
    this.clock = clock;
    this.maxTip = o.maxTip ?? Infinity; // the nozzle, mm past the rest
    this.headMm = o.headMm ?? Infinity;
    this.present = true; // powered and on the bus
    this.state = STATE_READY;
    this.chan = 0;
    this.silk = o.loaded ?? 0; // bit n = channel n+1 has filament
    this.insert = 0; // new-spool flags (F22/F23)
    this.stall = 0;
    this.busyUntil = 0;
    this.after = null; // what happens when the move ends
    // each channel's strand, tip and end in mm past its rest: on its spool
    // it has no end here
    this.strands = [1, 2, 3, 4].map(() => ({ tip: 0, end: -Infinity }));
    this.rest = [null, null, null, null]; // ... and what is left of one that ran out
    this.move = null; // {ch, strand, mmPerS, t0, tip0, end0, len}
    this.fault = ''; // one of IFS_FAULTS
    this.irun = { 1: 16, 2: 16 };
  }

  /** Where a strand is now: its tip and its end */
  _at(strand) {
    const m = this.move;
    if (!m || m.strand !== strand) return strand;
    const t = Math.min(this.clock() - m.t0, Math.abs(m.len / m.mmPerS));
    let d = Math.max(-m.tip0, Math.min(this.maxTip - m.tip0, m.mmPerS * t));
    // the IFS's gears push it only while they have it
    if (d > 0) d = Math.min(d, Math.max(0, -m.end0));
    return { tip: m.tip0 + d, end: m.end0 + d };
  }

  /** The tip of a channel's strand now (mm past its rest) */
  tipAt(ch) { return this._at(this.strands[ch - 1]).tip; }

  /** What a channel has in its tube, the one nearest the head first. A
   * strand fed behind what is left of the last one pushes it along */
  inTube(ch) {
    const all = [];
    const rest = this.rest[ch - 1];
    const next = this.loaded(ch) ? { ch, strand: this.strands[ch - 1], ...this._at(this.strands[ch - 1]) } : null;
    if (rest) {
      const { tip, end } = this._at(rest);
      const push = next ? Math.max(0, next.tip - end) : 0;
      all.push({ ch, strand: rest, tip: Math.min(this.maxTip, tip + push), end: end + push });
    }
    if (next) all.push(next);
    return all;
  }

  /** The extruder moved a strand: by mm (+ in, - out) */
  shift(ch, strand, mm) {
    strand.tip = Math.min(this.maxTip, Math.max(0, strand.tip + mm));
    strand.end += mm;
    this._settle(ch);
  }

  // What is left of a strand, after a move: gone when it is out of the
  // extruder's gears (melted), or back out of the IFS
  _settle(ch) {
    const rest = this.rest[ch - 1];
    if (!rest || this.move?.strand === rest) return;
    const { tip, end } = this.inTube(ch)[0];
    Object.assign(rest, { tip, end });
    if (rest.tip <= 0 || rest.end >= this.headMm + GEARS_MM) this.rest[ch - 1] = null;
  }

  _stopMove() {
    const m = this.move;
    if (!m) return;
    Object.assign(m.strand, this._at(m.strand));
    this.move = null;
    this._settle(m.ch);
  }

  _startMove(state, seconds, after = null) {
    this._stopMove();
    this.state = state;
    this.busyUntil = this.clock() + seconds;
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
  insertSpool(ch) {
    this.silk |= 1 << (ch - 1); this.insert |= 1 << (ch - 1);
    this.strands[ch - 1] = { tip: 0, end: -Infinity };
    const rest = this.rest[ch - 1];
    if (rest) rest.end = Math.max(0, rest.end); // the new one is behind it
  }
  /** The spool is empty (or its filament cut): the channel reads empty; a
   * strand on its way stays, and ends here */
  removeSpool(ch) {
    if (!this.loaded(ch)) return;
    const s = this.strands[ch - 1];
    const m = this.move?.strand === s ? this.move : null;
    if (m) this._stopMove();
    this.silk &= ~(1 << (ch - 1));
    if (s.tip > 0) {
      const rest = this.rest[ch - 1] = { tip: s.tip, end: -INLET_MM };
      // the gears still have it, and go on with it
      const t = this.clock();
      if (m) this.move = { ...m, strand: rest, t0: t, tip0: rest.tip, end0: rest.end, len: m.len - Math.abs(m.mmPerS) * (t - m.t0) };
    }
    this.strands[ch - 1] = { tip: 0, end: -Infinity };
  }
  /** The strand pulled right out of the IFS */
  _eject(ch) {
    this.silk &= ~(1 << (ch - 1));
    this.strands[ch - 1] = { tip: 0, end: -Infinity };
  }
  setFault(f) {
    this.fault = IFS_FAULTS.includes(f) ? f : '';
    // it finds its home now
    if (this.state === STATE_HOMING && this.fault !== 'home') this.busyUntil = this.clock() + 0.5;
  }
  /** Its power: on again it starts afresh, its strands where they were */
  setPower(on) {
    if (on === this.present) return;
    this._stopMove();
    this.present = on;
    this.after = null;
    this.chan = this.insert = this.stall = 0;
    this.state = STATE_READY;
    if (on) this._select(0.5);
  }

  // The switch between the channels: it homes first, for ever if it can't
  _select(seconds) {
    if (this.fault === 'home') this._startMove(STATE_HOMING, Infinity);
    else this._startMove(1, seconds);
  }

  // The feeder's gears on channel ch for len mm. What they hold moves: its
  // strand, or what is left of one while its end is still in them
  _feed(state, ch, mmPerS, len, after = null) {
    const rest = this.rest[ch - 1];
    const strand = this.loaded(ch) ? this.strands[ch - 1] : rest && rest.end < 0 ? rest : null;
    if (strand && this.fault === `jam${ch}`) {
      this._startMove(state, JAM_S, () => { this.state = STATE_FAULT; this.stall |= 1 << (ch - 1); });
      return;
    }
    this._startMove(state, len / Math.abs(mmPerS), after);
    // an empty lane turns its gears with nothing in them
    if (strand) this.move = { ch, strand, mmPerS, t0: this.clock(), tip0: strand.tip, end0: strand.end, len };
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
      case 18: this._select(0.3); return 'F18 ok';
      case 24:
        if (!(c >= 1 && c <= 4)) return 'F24 ok. no chan.';
        this.chan = c; this._select(0.5);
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
        const mmPerS = mmPerMin / 60;
        if (f === 10) {
          this._feed(FEEDING + STRIDE * (ch - 1), ch, mmPerS, len);
          return `F10 ok. FFS channel ${ch} feeding.`;
        }
        // a long pull takes the strand out of the IFS (an eject)
        const after = len >= 500 && this.loaded(ch) ? () => this._eject(ch) : null;
        this._feed(EXITING + STRIDE * (ch - 1), ch, -mmPerS, len, after);
        return `F11 ok. FFS channel ${ch} exiting.`;
      }
      default: return null;
    }
  }
}

/**
 * @param {any} FS Pyodide's FS
 * @param {string} path /dev/ad5x-ifs
 * @param {number} minor a device number free in klippyhost.js's 64:*
 * @param {{clock: () => number, loaded?: number, onHead?: (present: boolean) => void}} o
 */
export function addAd5xIfs(FS, path, minor, o) {
  const clock = o.clock;
  const unit = new IfsUnit(clock, { loaded: o.loaded ?? 0, maxTip: HEAD_MM + NOZZLE_MM, headMm: HEAD_MM });
  let plugged = false;
  let rx = '', tx = [];
  let head = false;
  const enc = new TextEncoder();

  const tubes = () => [1, 2, 3, 4].flatMap((ch) => unit.inTube(ch));
  const refresh = () => {
    unit.tick();
    const now = tubes().some((s) => s.tip >= HEAD_MM && s.end <= HEAD_MM);
    if (now !== head) { head = now; o.onHead?.(now); }
  };
  const line = (l) => {
    if (!unit.present || !plugged) return; // switched off, or not on the cable: no answer
    const reply = unit.handle(l.replace(/\r$/, ''));
    if (reply != null) tx.push(...enc.encode(reply), 13, 10);
  };

  const dev = FS.makedev(64, minor);
  FS.registerDevice(dev, {
    open() {},
    close() {},
    read(stream, buffer, offset, length) {
      refresh();
      if (!tx.length) throw new FS.ErrnoError(EAGAIN);
      const k = Math.min(length, tx.length);
      buffer.set(tx.slice(0, k), offset);
      tx = tx.slice(k);
      return k;
    },
    write(stream, buffer, offset, length) {
      refresh();
      for (const v of buffer.subarray(offset, offset + length)) {
        const ch = String.fromCharCode(v & 0xff);
        if (ch === '\n') { line(rx); rx = ''; } else rx += ch;
      }
      return length;
    },
    poll() {
      refresh();
      return POLLOUT | (tx.length ? POLLIN : 0);
    },
  });

  // the printer's own UART: there with or without an IFS on it
  FS.mkdirTree(path.slice(0, path.lastIndexOf('/')));
  FS.mkdev(path, dev);

  return {
    unit,
    headMm: HEAD_MM,
    /** The IFS's cable in, or out: then nobody answers on its port */
    plug(on) {
      if (on === plugged) return;
      plugged = on;
      rx = ''; tx = [];
    },
    get plugged() { return plugged; },
    get head() { return head; },
    refresh,
    /** The cutter went through: a strand in the head ends at the blade */
    cut() {
      for (const { strand, tip, end } of tubes())
        if (tip > HEAD_MM + CUT_MM && end < HEAD_MM + CUT_MM && unit.move?.strand !== strand) strand.tip = HEAD_MM + CUT_MM;
      refresh();
    },
    /** The extruder moved mm (E, + in): the strand in its gears follows */
    extrude(mm) {
      if (!mm) return;
      let best = null;
      for (const s of tubes()) {
        // a strand the IFS is moving goes with the IFS
        if (unit.move?.strand === s.strand) continue;
        if (s.tip >= HEAD_MM - GRIP_MM && (!best || s.tip > best.tip)) best = s;
      }
      if (!best) return;
      // a retract lets go of the strand where it leaves the gears
      unit.shift(best.ch, best.strand, Math.max(mm, HEAD_MM - GRIP_MM - best.tip));
      refresh();
    },
    /** Each channel: what the card shows */
    lanes() {
      return [1, 2, 3, 4].map((ch) => ({
        lane: ch, present: unit.present, loaded: unit.loaded(ch), ranOut: !!unit.rest[ch - 1],
        tip: Math.round(unit.inTube(ch)[0]?.tip ?? 0), state: unit.state, chan: unit.chan,
      }));
    },
    /** A spool into channel lane (1-4), or run out there */
    setSpool(lane, on) {
      if (on && !unit.loaded(lane)) unit.insertSpool(lane);
      else if (!on && unit.loaded(lane)) unit.removeSpool(lane);
    },
    /** The IFS powered or not */
    setPower(on) { unit.setPower(on); },
    /** Something wrong with it: one of IFS_FAULTS, or '' */
    setFault(f) { unit.setFault(f); },
  };
}
