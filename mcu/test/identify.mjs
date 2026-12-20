// Klipper's MCU code in WebAssembly: each board answers Klipper's identify
// handshake with the data dictionary of its build, as the real board does.
//
// usage: node mcu/test/identify.mjs [board...]
//
// Copyright (C) 2026  Hunter Laux
// This file may be distributed under the terms of the GNU GPLv3 license.
import { readFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib';

const WASM = new URL('../../src/mcu/wasm/', import.meta.url);

function crc16(buf) {
  let crc = 0xffff;
  for (const b of buf) {
    let d = b ^ (crc & 0xff);
    d = (d ^ (d << 4)) & 0xff;
    crc = ((d << 8) | (crc >> 8)) ^ (d >> 4) ^ (d << 3);
    crc &= 0xffff;
  }
  return crc;
}
function vlq(v) {
  const out = [];
  if (v >= 0xc000000 || v < -0x4000000) out.push(((v >> 28) & 0x7f) | 0x80);
  if (v >= 0x180000 || v < -0x80000) out.push(((v >> 21) & 0x7f) | 0x80);
  if (v >= 0x3000 || v < -0x1000) out.push(((v >> 14) & 0x7f) | 0x80);
  if (v >= 0x60 || v < -0x20) out.push(((v >> 7) & 0x7f) | 0x80);
  out.push(v & 0x7f);
  return out;
}
function block(seq, payload) {
  const msg = [payload.length + 5, 0x10 | (seq & 0xf), ...payload];
  const c = crc16(msg);
  return Uint8Array.from([...msg, c >> 8, c & 0xff, 0x7e]);
}
function parseVlq(buf, pos) {
  let c = buf[pos++];
  let v = c & 0x7f;
  if ((c & 0x60) === 0x60) v |= -0x20;
  while (c & 0x80) {
    c = buf[pos++];
    v = (v << 7) | (c & 0x7f);
  }
  return [v, pos];
}

async function identify(board) {
  const create = (await import(new URL(`${board}.mjs`, WASM))).default;
  let wake = null;
  const M = await create({
    wasmWait: () => new Promise((r) => (wake = r)),
    wasmReset: () => new Promise(() => {}),
  });
  const buf = M._malloc(4096);
  let rx = [];
  const pump = () => {
    M._wasm_grant(M._wasm_now() + 1e6);
    if (wake) {
      const w = wake;
      wake = null;
      w();
    }
    for (;;) {
      const n = M._wasm_tx(buf, 4096);
      if (!n) break;
      rx.push(...M.HEAPU8.subarray(buf, buf + n));
    }
  };
  M._wasm_main();
  let seq = 0;
  let data = [];
  for (let offset = 0; ; ) {
    const blk = block(seq++, [1, ...vlq(offset), 40]); // identify offset count
    M.HEAPU8.set(blk, buf);
    M._wasm_rx(buf, blk.length);
    let resp = null;
    for (let i = 0; i < 200 && !resp; i++) {
      await new Promise((r) => setImmediate(r));
      pump();
      // identify_response (id 0): offset, data (len + bytes)
      if (!rx.length || rx.length < rx[0]) continue;
      const msg = rx.slice(0, rx[0]); // a block: its length comes first
      rx = rx.slice(rx[0]);
      if (msg.length < 5 || msg[2] !== 0) continue;
      let [off, p] = parseVlq(msg, 3);
      const len = msg[p++];
      resp = { off, bytes: msg.slice(p, p + len) };
    }
    if (!resp) throw new Error(`${board}: no identify_response at offset ${offset}`);
    if (resp.off !== offset) throw new Error(`${board}: offset ${resp.off}, asked ${offset}`);
    data.push(...resp.bytes);
    offset += resp.bytes.length;
    if (resp.bytes.length < 40) break;
  }
  const got = JSON.parse(inflateSync(Uint8Array.from(data)).toString());
  const want = JSON.parse(readFileSync(new URL(`${board}.dict`, WASM)));
  const same = JSON.stringify(got) === JSON.stringify(want);
  console.log(`${board}: ${data.length} bytes of dictionary, ${same ? 'same as' : 'DIFFERENT from'} ${board}.dict`
    + ` (${Object.keys(got.commands).length} commands, ${got.config.MCU}, ${got.config.CLOCK_FREQ} Hz)`);
  return same;
}

const boards = process.argv.slice(2).length ? process.argv.slice(2) : ['main', 'eboard', 'heater'];
let ok = true;
for (const b of boards) ok = (await identify(b)) && ok;
process.exit(ok ? 0 : 1);
