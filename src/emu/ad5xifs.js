// SPDX-License-Identifier: GPL-3.0-or-later
// The Flashforge AD5X's IFS on its own port (/dev/ad5x-ifs, the printer's
// ttyS4 in Kiln OS ifs.cfg), running Flashforge's firmware, as Kiln OS
// drives it by default: ifs.py's serial mode, one line per F-command. The
// unit is lanetag_hub.js's IfsUnit (after lanetag-hub's fake_ifs.py and
// Kiln OS docs/ad5x/ifs-protocol.md), with no hub in between.
//
// Each channel's strand has its tip (mm from where it rests to the head's
// filament sensor, HEAD_MM): feeds and pulls move it, and so does the
// extruder once the strand is in its gears (extrude()). onHead tells when
// a tip reaches the head sensor or leaves it: the AD5X's sensor is an ADC
// on the toolhead board ([temperature_sensor filamentValue] on PA3), read as
// filament present below 0.30 of full scale (ifs.cfg).
//
// The same interface as addLanetagHub (lanes, setSpool, extrude, plug), so
// the worker and the Peripherals card drive it as they drive the hub.
//
// This file may be distributed under the terms of the GNU GPLv3 license.

import { IfsUnit } from './lanetag_hub.js';

const EAGAIN = 6, EIO = 29, POLLIN = 1, POLLOUT = 4, POLLERR = 8;
// the AD5X: the IFS's outlets to the head sensor through the tube (assumed
// 700 mm: ifs.cfg loads up to load_length 1000 and stops at the sensor);
// the sensor to the nozzle, about ifs.cfg's push_length 90
const HEAD_MM = 700, NOZZLE_MM = 90;
// the extruder's gears hold a strand this far before the sensor and on
const GRIP_MM = 20;
// the blade, this far past the head's sensor: what is past it stays in
// the nozzle, the strand ends here (within stock's 60 mm unload pull)
const CUT_MM = 25;

/**
 * @param {any} FS Pyodide's FS
 * @param {string} path /dev/ad5x-ifs
 * @param {number} minor a device number free in klippyhost.js's 64:*
 * @param {{clock: () => number, loaded?: number, onHead?: (present: boolean) => void}} o
 */
export function addAd5xIfs(FS, path, minor, o) {
  const clock = o.clock;
  const unit = new IfsUnit(clock, { loaded: o.loaded ?? 0, maxTip: HEAD_MM + NOZZLE_MM });
  const units = [unit];
  let plugged = false, gone = false;
  let rx = '', tx = [];
  let head = false;
  const enc = new TextEncoder();

  const refresh = () => {
    unit.tick();
    const now = unit.present && [1, 2, 3, 4].some((ch) => unit.tipAt(ch) >= HEAD_MM);
    if (now !== head) { head = now; o.onHead?.(now); }
  };
  const line = (l) => {
    if (!unit.present) return; // switched off: no answer
    const reply = unit.handle(l.replace(/\r$/, ''));
    if (reply != null) tx.push(...enc.encode(reply), 13, 10);
  };

  const dev = FS.makedev(64, minor);
  FS.registerDevice(dev, {
    open() {},
    close() {},
    read(stream, buffer, offset, length) {
      if (gone) throw new FS.ErrnoError(EIO);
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
    headMm: HEAD_MM,
    /** The IFS's cable in (its port answers) or out */
    plug(on) {
      if (on === plugged) return;
      plugged = on;
      if (on) {
        gone = false; rx = ''; tx = [];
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
    /** The cutter went through: a strand in the head ends at the blade */
    cut() {
      for (let ch = 1; ch <= 4; ch++) {
        const tip = unit.tipAt(ch);
        if (unit.loaded(ch) && tip > HEAD_MM + CUT_MM) unit.shift(ch, HEAD_MM + CUT_MM - tip);
      }
      refresh();
    },
    /** The extruder moved mm (E, + in): the strand in its gears follows */
    extrude(mm) {
      if (!mm) return;
      let best = null;
      for (let ch = 1; ch <= 4; ch++) {
        const tip = unit.tipAt(ch);
        // a strand the IFS is moving goes with the IFS
        if (unit.move?.ch === ch) continue;
        if (unit.loaded(ch) && tip >= HEAD_MM - GRIP_MM && (!best || tip > best.tip)) best = { ch, tip };
      }
      if (!best) return;
      // a retract lets go of the strand where it leaves the gears
      unit.shift(best.ch, Math.max(mm, HEAD_MM - GRIP_MM - best.tip));
      refresh();
    },
    /** Each channel: what the card shows */
    lanes() {
      return [1, 2, 3, 4].map((ch) => ({
        lane: ch, unit: 1, present: unit.present, loaded: unit.loaded(ch),
        tip: Math.round(unit.tipAt(ch)), state: unit.state, chan: unit.chan,
      }));
    },
    /** A spool in or out of channel lane (1-4) */
    setSpool(lane, on) {
      if (on && !unit.loaded(lane)) unit.insertSpool(lane);
      else if (!on && unit.loaded(lane)) unit.removeSpool(lane);
    },
    /** The IFS powered or not */
    setUnit(_, on) { unit.present = on; },
  };
}
