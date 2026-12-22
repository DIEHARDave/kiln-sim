// A Bluetooth kitchen scale near the printer, for LaneTag for Klipper's
// Bluetooth scale (lanetag/bluetooth_scale.py, run here by py/kiln_ble.py
// in place of BlueZ): a Renpho ES-SNG01, as it notifies on 1A12. Each frame
// is 55 AA | 14 live or 10 settled | 00 04 | int32 BE grams | sum8
// (ha-renpho-food-scale's PROTOCOL.md), settled 1.2 s after the weight
// last moved, on the printer's clock. Its tare (written to 1A11) makes
// what is on the pan read 0 g. Powered off, it isn't heard at all.
//
// This file may be distributed under the terms of the GNU GPLv3 license.

/** One Renpho weight frame (bytes) */
export function renphoFrame(grams, settled) {
  const g = grams | 0;
  const b = [0x55, 0xaa, settled ? 0x10 : 0x14, 0x00, 0x04,
    (g >>> 24) & 0xff, (g >>> 16) & 0xff, (g >>> 8) & 0xff, g & 0xff];
  b.push(b.reduce((a, c) => a + c, 0) & 0xff);
  return b;
}

export const SETTLE = 1.2;   // seconds after the last move

/**
 * The scale: name, address and rssi as BlueZ would show them; present: it
 * is on (advertising, or linked); setWeight from the page; take() the
 * frames since the last call (one: the pan now); tare() as Renpho's tare
 * command. now(): the printer's clock, in seconds.
 */
export function addBleScale(opts) {
  const now = opts.now;
  const s = {
    name: 'ES-SNG01',
    address: 'CF:EA:05:19:31:76',
    rssi: -62,
    present: opts.present !== false,
    grams: opts.weight | 0,
    offset: 0,
    movedAt: -Infinity,
    setWeight(g) {
      g = Math.max(0, g | 0);
      if (g !== s.grams) {
        s.grams = g;
        s.movedAt = now();
      }
    },
    setPresent(on) {
      s.present = !!on;
      // a scale switched on starts from a zero of its own
      if (on) { s.offset = 0; s.movedAt = now(); }
    },
    tare() {
      s.offset = s.grams;
      s.movedAt = now();
    },
    take() {
      if (!s.present) return [];
      return [renphoFrame(s.grams - s.offset, now() - s.movedAt >= SETTLE)];
    },
  };
  return s;
}
