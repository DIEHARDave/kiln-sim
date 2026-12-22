// A PN532 NFC reader on a USB-serial adapter (HSU, 115200), as a device in
// Pyodide's FS: lanetag-klipper's own PN532 driver (readers/pn532.py)
// talks to it as to the real chip. It answers what that driver sends:
// SAMConfiguration, GetFirmwareVersion (v1.6), RFConfiguration,
// InListPassiveTarget, InDataExchange (an NTAG's READ and WRITE),
// InCommunicateThru and InRelease; any other command (the LaneTag
// Bridge's own) gets the chip's syntax error frame, as a real PN532's
// does. One tag at a time lies on it: an NTAG215 image (ntag215()).
//
// This file may be distributed under the terms of the GNU GPLv3 license.

const EAGAIN = 6, EIO = 29, POLLIN = 1, POLLOUT = 4, POLLERR = 8;
const ACK = [0x00, 0x00, 0xff, 0x00, 0xff, 0x00];
const SYNTAX_ERROR = [0x00, 0x00, 0xff, 0x01, 0xff, 0x7f, 0x81, 0x00];
const NTAG215_PAGES = 135;

function frame(body) {
  const len = body.length;
  const sum = body.reduce((a, b) => a + b, 0);
  return [0x00, 0x00, 0xff, len, (-len) & 0xff, ...body, (-sum) & 0xff, 0x00];
}

/**
 * The reader at `path` (made when plugged in, gone when not).
 * @param {any} FS  Pyodide's FS
 * @param {string} path  e.g. /dev/ttyUSB0
 * @param {number} minor  a device number free in klippyhost.js's 64:*
 * @param {(tag: {uid: number[], memory: Uint8Array}) => void} [onWrite]  a tag written to (NFC_WRITE)
 */
export function addPn532(FS, path, minor, onWrite = () => {}) {
  let plugged = false;
  let tag = null; // {uid: number[], memory: Uint8Array}
  let selected = false;
  let rx = []; // from klippy
  let tx = []; // to klippy
  let gone = false; // unplugged while open: the open file fails

  const reply = (cmd, data) => tx.push(...ACK, ...frame([0xd5, cmd + 1, ...data]));
  const command = (cmd, p) => {
    switch (cmd) {
      case 0x14: return reply(cmd, []); // SAMConfiguration
      case 0x02: return reply(cmd, [0x32, 0x01, 0x06, 0x07]); // PN532 v1.6
      case 0x32: return reply(cmd, []); // RFConfiguration
      case 0x4a: { // InListPassiveTarget
        if (!tag) { selected = false; return reply(cmd, [0x00]); }
        selected = true;
        return reply(cmd, [0x01, 0x01, 0x00, 0x44, 0x00, tag.uid.length, ...tag.uid]);
      }
      case 0x40: { // InDataExchange: Tg, then the tag's command
        if (!tag || !selected) return reply(cmd, [0x01]); // timeout: no tag
        const [op, page] = [p[1], p[2]];
        const pages = tag.memory.length / 4;
        if (op === 0x30 && page < pages) {
          const out = [];
          for (let i = 0; i < 16; i++) out.push(tag.memory[(page * 4 + i) % tag.memory.length]);
          return reply(cmd, [0x00, ...out]);
        }
        if (op === 0xa2 && page >= 4 && page < pages - 5 && p.length >= 7) {
          tag.memory.set(p.slice(3, 7), page * 4);
          onWrite(tag);
          return reply(cmd, [0x00]);
        }
        return reply(cmd, [0x01]);
      }
      case 0x42: return reply(cmd, [0x01]); // InCommunicateThru: nothing answers
      case 0x52: selected = false; return reply(cmd, [0x00]); // InRelease
      default: tx.push(...ACK, ...SYNTAX_ERROR);
    }
  };
  const parse = () => {
    for (;;) {
      let s = -1;
      for (let i = 0; i + 2 < rx.length; i++)
        if (rx[i] === 0 && rx[i + 1] === 0 && rx[i + 2] === 0xff) { s = i; break; }
      if (s < 0) { rx = rx.slice(Math.max(0, rx.length - 2)); return; }
      if (rx.length < s + 5) { rx = rx.slice(s); return; }
      const len = rx[s + 3], lcs = rx[s + 4];
      if (len === 0 && lcs === 0xff) { rx = rx.slice(s + 6); continue; } // an ACK from the host
      if (((len + lcs) & 0xff) !== 0) { rx = rx.slice(s + 1); continue; }
      if (rx.length < s + 5 + len + 2) { rx = rx.slice(s); return; }
      const body = rx.slice(s + 5, s + 5 + len);
      rx = rx.slice(s + 5 + len + 2);
      if (body[0] === 0xd4) command(body[1], body.slice(2));
    }
  };

  const dev = FS.makedev(64, minor);
  FS.registerDevice(dev, {
    open(stream) { stream.pn532Gone = false; },
    close() {},
    read(stream, buffer, offset, length) {
      if (stream.pn532Gone || gone) throw new FS.ErrnoError(EIO);
      if (!tx.length) throw new FS.ErrnoError(EAGAIN);
      const n = Math.min(length, tx.length);
      buffer.set(tx.slice(0, n), offset);
      tx = tx.slice(n);
      return n;
    },
    write(stream, buffer, offset, length) {
      if (gone) throw new FS.ErrnoError(EIO);
      // (Emscripten's heap view is signed: 0xFF comes as -1)
      for (const b of buffer.subarray(offset, offset + length)) rx.push(b & 0xff);
      parse();
      return length;
    },
    poll() { return gone ? POLLIN | POLLERR : POLLOUT | (tx.length ? POLLIN : 0); },
  });

  const reader = {
    /** Plug the reader in (its device appears) or pull it */
    plug(on) {
      if (on === plugged) return;
      plugged = on;
      if (on) {
        gone = false; rx = []; tx = []; selected = false;
        FS.mkdirTree(path.slice(0, path.lastIndexOf('/')));
        FS.mkdev(path, dev);
      } else {
        gone = true; // an open port fails from now on, as an unplugged adapter's does
        try { FS.unlink(path); } catch { /* not there */ }
      }
    },
    /** Lay a tag on the reader (null: take it off) */
    setTag(t) { tag = t; if (!t) selected = false; },
    get plugged() { return plugged; },
    get tag() { return tag; },
  };
  return reader;
}

/**
 * An NTAG215's memory with `ndef` (an NDEF message) on it, as a new tag
 * from the reel holds it: the UID and its check bytes in pages 0-2, the
 * capability container (NDEF, 496 bytes), the message's TLV from page 4.
 * @param {number[]} uid  7 bytes, the first 0x04 (NXP)
 * @param {Uint8Array | number[]} ndef
 */
export function ntag215(uid, ndef) {
  const m = new Uint8Array(NTAG215_PAGES * 4);
  const [u0, u1, u2, u3, u4, u5, u6] = uid;
  m.set([u0, u1, u2, 0x88 ^ u0 ^ u1 ^ u2, u3, u4, u5, u6, u3 ^ u4 ^ u5 ^ u6, 0x48, 0, 0], 0);
  m.set([0xe1, 0x10, 0x3e, 0x00], 12);
  const tlv = ndef.length < 0xff ? [0x03, ndef.length] : [0x03, 0xff, ndef.length >> 8, ndef.length & 0xff];
  m.set([...tlv, ...ndef, 0xfe], 16);
  return m;
}

/** One NDEF record of MIME type `type` with `payload` (a whole message) */
export function ndefMime(type, payload) {
  const t = new TextEncoder().encode(type);
  const p = typeof payload === 'string' ? new TextEncoder().encode(payload) : payload;
  const short = p.length < 256;
  const head = [(short ? 0xd2 : 0xc2), t.length,
    ...(short ? [p.length] : [p.length >>> 24, (p.length >> 16) & 0xff, (p.length >> 8) & 0xff, p.length & 0xff])];
  return Uint8Array.from([...head, ...t, ...p]);
}

/**
 * An OpenSpool tag (NDEF application/json, "protocol": "openspool") for a
 * spool: what OpenSpool's writers and LaneTag's NFC_WRITE put on one.
 * @param {{type: string, color_hex: string, brand?: string, min_temp?: number, max_temp?: number,
 *          bed_min_temp?: number, bed_max_temp?: number, weight?: number}} spool
 */
export function openspoolNdef(spool) {
  const json = { protocol: 'openspool', version: '1.0', ...Object.fromEntries(
    Object.entries(spool).map(([k, v]) => [k, typeof v === 'number' ? String(v) : v])) };
  return ndefMime('application/json', JSON.stringify(json));
}

/** A stable 7-byte NXP UID from a name */
export function uidFor(name) {
  let h = 2166136261;
  for (const c of name) h = Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0;
  const out = [0x04];
  for (let i = 0; i < 6; i++) { h = Math.imul(h ^ i, 16777619) >>> 0; out.push(h & 0xff); }
  return out;
}
