// The page's card reader model (src/emu/pn532.js) on stdio, for
// usbreader.py: one JSON object a line. In: {rx: hex} (from the port),
// {reader: 'pn532' | 'bridge' | 'none'}, {tag: ...}, {weight: grams}. Out:
// {tx: hex}, {written: {uid, memory}} (a tag the host wrote to).
//
// This file may be distributed under the terms of the GNU GPLv3 license.
import { createInterface } from 'node:readline';
import { addPn532, ntag215, openspoolNdef, ndefMime, uidFor } from '../../src/emu/pn532.js';

const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const hex = (b) => Buffer.from(b).toString('hex');

// as much of Pyodide's FS as the model uses
let ops = null;
class ErrnoError extends Error { constructor(errno) { super(`errno ${errno}`); this.errno = errno; } }
const FS = { ErrnoError, makedev: (a, b) => a * 256 + b, registerDevice: (_, o) => { ops = o; },
             mkdirTree() {}, mkdev() {}, unlink() {} };

/** An NDEF text record, as phone apps write "SPOOL:12" */
function ndefText(text) {
  const t = Buffer.from(text, 'utf8');
  const p = [0x02, 0x65, 0x6e, ...t]; // UTF-8, "en"
  if (p.length > 255) throw new Error('the text is too long');
  return Uint8Array.from([0xd1, 1, p.length, 0x54, ...p]);
}

/** {memory: hex} (a tag as read from a real one), {text}, {openspool: {...}}, {mime, payload} or {} (blank);
 *  uid: hex, or made from the content */
function tagImage(t) {
  const uid = t.uid ? [...Buffer.from(t.uid, 'hex')] : uidFor(JSON.stringify(t));
  if (uid.length !== 7) throw new Error('uid: 7 bytes in hex');
  if (t.memory) return { uid, memory: Uint8Array.from(Buffer.from(t.memory, 'hex')) };
  const ndef = t.text ? ndefText(t.text) : t.openspool ? openspoolNdef(t.openspool)
    : t.mime ? ndefMime(t.mime, t.payload ?? '') : [];
  return { uid, memory: ntag215(uid, ndef) };
}

let reader = null, stream = null, tag = null;
const written = (t) => out({ written: { uid: hex(t.uid), memory: hex(t.memory) } });

createInterface({ input: process.stdin }).on('line', (line) => {
  try {
    const m = JSON.parse(line);
    if ('reader' in m) {
      reader?.plug(false);
      reader = null;
      if (m.reader !== 'none') {
        reader = addPn532(FS, '/dev/reader', 1, written, { bridge: m.reader === 'bridge' });
        reader.plug(true);
        stream = {};
        ops.open(stream);
        reader.setTag(tag);
      }
    }
    if ('tag' in m) {
      tag = m.tag ? tagImage(m.tag) : null;
      reader?.setTag(tag);
      out({ tag: tag && hex(tag.uid) });
    }
    if ('weight' in m) reader?.setWeight(m.weight);
    if (m.rx && reader) {
      const rx = Buffer.from(m.rx, 'hex');
      ops.write(stream, rx, 0, rx.length);
      const buf = new Uint8Array(1024);
      const all = [];
      while (ops.poll() & 1) all.push(...buf.slice(0, ops.read(stream, buf, 0, buf.length)));
      if (all.length) out({ tx: hex(all) });
    }
  } catch (e) {
    out({ error: String(e.message ?? e) });
  }
}).on('close', () => process.exit(0));
