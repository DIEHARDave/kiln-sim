import { describe, expect, it } from 'vitest';
import { addLanetagHub } from '../src/emu/lanetag_hub.js';

// the hub's firmware, as hub/build.sh builds it (not in git)
const fs = (globalThis as unknown as { process: { getBuiltinModule(m: string): {
  existsSync(u: URL): boolean; readFileSync(u: URL): Uint8Array } } }).process.getBuiltinModule('node:fs');
const WASM = new URL('../public/hub/lanetag-hub.wasm', import.meta.url);
const wasm = fs.existsSync(WASM) ? new WebAssembly.Module(fs.readFileSync(WASM)) : null;

// Pyodide's FS, as much of it as the hub uses
function fakeFS() {
  const devices = new Map<number, any>();
  const nodes = new Map<string, number>();
  class ErrnoError extends Error { constructor(public errno: number) { super(`errno ${errno}`); } }
  return {
    ErrnoError, nodes,
    makedev: (ma: number, mi: number) => ma * 256 + mi,
    registerDevice: (dev: number, ops: any) => devices.set(dev, ops),
    mkdirTree: () => {},
    mkdev: (path: string, dev: number) => nodes.set(path, dev),
    unlink: (path: string) => { if (!nodes.delete(path)) throw new ErrnoError(44); },
    ops: (path: string) => devices.get(nodes.get(path)!),
  };
}

const PATH = '/dev/ttyACM0';

function setup(o: { loaded?: number[]; headMm?: number } = {}) {
  const fs = fakeFS();
  const t = { now: 100 };
  const heads: boolean[] = [];
  const hub = addLanetagHub(fs, PATH, 41, wasm!, {
    units: 2, clock: () => t.now, loaded: o.loaded ?? [0b0101, 0b0010], headMm: o.headMm ?? 300,
    onHead: (p: boolean) => heads.push(p),
  });
  hub.plug(true);
  const send = (line: string): string => {
    const ops = fs.ops(PATH);
    const out = Int8Array.from(new TextEncoder().encode(line + '\r\n'));
    ops.write({}, out, 0, out.length);
    const buf = new Int8Array(1024);
    try {
      const n = ops.read({}, buf, 0, buf.length);
      return new TextDecoder().decode(Uint8Array.from(buf.subarray(0, n), (b) => b & 0xff)).replace(/\r\n$/, '');
    } catch (e: any) {
      if (e.errno === 6) return ''; // EAGAIN: no reply
      throw e;
    }
  };
  return { fs, t, hub, heads, send };
}

describe.skipIf(!wasm)('LaneTag Hub (lanetag_hub.js + the firmware\'s mux; hub/build.sh first)', () => {
  it('answers Z2 as the hub and merges both units into one 8-channel F13', () => {
    const { send } = setup();
    expect(send('Z2')).toMatch(/LaneTag Hub/);
    const f13 = send('F13');
    expect(f13).toMatch(/^F13 ok\./);
    // unit 1 lanes 1+3, unit 2 lane 2 (= global lane 6)
    expect(f13).toMatch(/silk_state: 37\b/);
  });

  it('routes a channel to its unit: F24 C6 selects unit 2 channel 2', () => {
    const { send, hub } = setup();
    expect(send('F24 C6')).toMatch(/^F24 ok\. chan 6\./);
    expect(hub.units[1].chan).toBe(2);
    expect(hub.units[0].chan).toBe(0);
  });

  it('a feed reaches the head sensor in emulated time, F112 stops it', () => {
    const { send, hub, t, heads } = setup({ headMm: 300 });
    expect(send('F10 C3 L1000 S1200')).toMatch(/^F10 ok\. FFS channel 3 feeding\./);
    t.now += 10; // 20 mm/s: 200 mm
    hub.refresh();
    expect(hub.head).toBe(false);
    t.now += 6; // 320 mm
    hub.refresh();
    expect(hub.head).toBe(true);
    expect(heads).toEqual([true]);
    expect(send('F112')).toMatch(/^F112 ok/);
    const tip = hub.lanes()[2].tip;
    t.now += 10;
    expect(hub.lanes()[2].tip).toBe(tip);
    // pull back: the sensor clears
    expect(send('F11 C3 L100 S600')).toMatch(/^F11 ok\. FFS channel 3 exiting\./);
    t.now += 10;
    hub.refresh();
    expect(hub.head).toBe(false);
    expect(heads).toEqual([true, false]);
  });

  it('the extruder moves the strand in its gears: a retract clears the sensor', () => {
    const { send, hub, t } = setup({ headMm: 300 });
    send('F10 C1 L1000 S1200');
    t.now += 16; // 320 mm: at the sensor
    hub.refresh();
    send('F112');
    expect(hub.head).toBe(true);
    hub.extrude(72); // into the hotend
    expect(hub.lanes()[0].tip).toBe(372); // no further than the nozzle (72 mm past the sensor)
    hub.extrude(-100); // the extruder's unload retract
    expect(hub.head).toBe(false);
    expect(hub.lanes()[0].tip).toBe(280);
    hub.extrude(-500); // it let go where the strand left its gears
    expect(hub.lanes()[0].tip).toBe(280);
    hub.extrude(-50);
    expect(hub.lanes()[0].tip).toBe(280);
  });

  it('an empty lane feeds nothing; a spool put in shows in F13', () => {
    const { send, hub, t } = setup({ headMm: 50 });
    send('F10 C2 L500 S1200');
    t.now += 30;
    hub.refresh();
    expect(hub.head).toBe(false);
    hub.setSpool(2, true);
    t.now += 0.3; // the hub's F13 cache polls a present unit every 250 ms
    hub.refresh();
    expect(send('F13')).toMatch(/silk_state: 39\b/);
  });

  it('an unpowered unit drops out; unplugged, the port fails', () => {
    const { send, hub, fs, t } = setup();
    hub.setUnit(2, false);
    t.now += 5;
    hub.refresh();
    expect(send('F13')).toMatch(/silk_state: 5\b/);
    const ops = fs.ops(PATH);
    hub.plug(false);
    expect(() => ops.read({}, new Int8Array(8), 0, 8)).toThrow(/errno 29/);
    expect(fs.nodes.has(PATH)).toBe(false);
  });
});
