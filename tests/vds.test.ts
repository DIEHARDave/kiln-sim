import { beforeEach, describe, expect, it } from 'vitest';
import { addVds } from '../src/emu/vds.js';

// Pyodide's FS, as far as a device needs it
class FakeFS {
  nodes = new Map<string, number>();
  devs = new Map<number, any>();
  ErrnoError = class extends Error { constructor(public errno: number) { super(String(errno)); } };
  makedev(a: number, b: number) { return a * 256 + b; }
  registerDevice(dev: number, ops: any) { this.devs.set(dev, ops); }
  mkdirTree() {}
  mkdev(path: string, dev: number) { this.nodes.set(path, dev); }
  unlink(path: string) { if (!this.nodes.delete(path)) throw new Error('ENOENT'); }
  open(path: string) { return this.devs.get(this.nodes.get(path)!); }
}
const EAGAIN = 6, EIO = 29, POLLIN = 1, POLLOUT = 4, POLLERR = 8;

let FS: FakeFS;
let now: number;
beforeEach(() => { FS = new FakeFS(); now = 0; });

const write = (port: any, text: string) => {
  const b = new TextEncoder().encode(text);
  return port.write({}, b, 0, b.length);
};
const read = (port: any) => {
  const b = new Uint8Array(512);
  return new TextDecoder().decode(b.subarray(0, port.read({}, b, 0, 512)));
};
const failure = (f: () => unknown) => { try { f(); return 0; } catch (e) { return (e as { errno: number }).errno; } };

describe('the VDS in the Creator 5\'s socket', () => {
  const PATH = '/dev/ttyS3';
  const make = () => addVds(FS, PATH, 42, { now: () => now, socket: true });

  it('has its port with no dryer in it, and nobody answers there', () => {
    make();
    const port = FS.open(PATH);
    expect(write(port, 'M14\n')).toBe(4);
    expect(failure(() => read(port))).toBe(EAGAIN);
    expect(port.poll()).toBe(POLLOUT);
  });

  it('goes silent when pulled and answers again when back, the port open all along', () => {
    const vds = make();
    vds.plug(true);
    const port = FS.open(PATH);
    write(port, 'M10 C0 L60 S120\n');
    expect(read(port)).toBe('M10 ok.\r\n');
    // an answer on its way is lost with the cable
    write(port, 'M14\n');
    vds.plug(false);
    expect(FS.nodes.has(PATH)).toBe(true);
    expect(failure(() => read(port))).toBe(EAGAIN);
    write(port, 'M11 C2\n');
    expect(failure(() => read(port))).toBe(EAGAIN);
    vds.plug(true);
    expect(failure(() => read(port))).toBe(EAGAIN);
    // the dryer has its own power: it dried on, and never heard M11
    write(port, 'M14\n');
    expect(read(port)).toContain('A:2 2 ');
  });
});

describe('the VDS on a USB adapter', () => {
  it('takes its port with it', () => {
    const PATH = '/dev/ttyUSB0';
    const vds = addVds(FS, PATH, 42, { now: () => now });
    expect(FS.nodes.has(PATH)).toBe(false);
    vds.plug(true);
    const port = FS.open(PATH);
    write(port, 'M16\n');
    expect(read(port)).toMatch(/^M16 ok\. V/);
    vds.plug(false);
    expect(FS.nodes.has(PATH)).toBe(false);
    expect(failure(() => read(port))).toBe(EIO);
    expect(failure(() => write(port, 'M16\n'))).toBe(EIO);
    expect(port.poll()).toBe(POLLIN | POLLERR);
  });
});

describe('the VDS\'s chambers', () => {
  it('dry to the time asked, and a broken fan ends a run', () => {
    const vds = addVds(FS, '/dev/ttyUSB0', 42, { now: () => now, roomRh: 60 });
    vds.plug(true);
    const port = FS.open('/dev/ttyUSB0');
    write(port, 'M10 C2 L50 S60\n');
    now = 1800;
    let [a, b] = vds.view().chambers;
    expect([a.state, a.temp, a.remaining]).toEqual([2, 50, 30]);
    expect(a.rh).toBeLessThan(40);
    vds.setFault(1, 'fan');
    now = 1801;
    [a, b] = vds.view().chambers;
    expect([a.state, b.state]).toEqual([2, 0]);
    now = 3700;
    expect(vds.view().chambers[0].state).toBe(0);
  });

  it('a bad command gets no answer', () => {
    const vds = addVds(FS, '/dev/ttyUSB0', 42, { now: () => now });
    vds.plug(true);
    const port = FS.open('/dev/ttyUSB0');
    for (const cmd of ['M10 C0 L200 S60', 'M19', 'hello']) {
      write(port, cmd + '\n');
      expect(failure(() => read(port))).toBe(EAGAIN);
    }
  });
});
