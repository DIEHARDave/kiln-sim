// Start the emulated printer: the board (QEMU in wasm, a firmware image)
// on the page, and klippy (Pyodide) in lockstep on its clock in a worker.
//
// Copyright (C) 2026  Hunter Laux
// This file may be distributed under the terms of the GNU GPLv3 license.

import { loadFirmware } from './firmware';
import { KilnBoard, LOCKSTEP } from './kilnboard.js';
import type { FromWorker, HubLane, IfsLane, Peripherals, ToWorker, VdsView } from './klippy.worker';
import type { U1Tag } from '../peripherals';
import type { Status } from '../sim/moonraker';
import type { DiskFiles } from './disk';

const QEMU_JS = '/qemu/qemu-system-arm.js';
// ?qemu=/qemu-prof/qemu-system-arm.js: another build of the same QEMU (one
// linked with --profiling-funcs, for a CPU profile); only from this site
const qemuJs = (): string => {
  const q = new URLSearchParams(location.search).get('qemu');
  return q && /^\/qemu[\w-]*\/qemu-system-arm\.js$/.test(q) ? q : QEMU_JS;
};

export interface SessionOptions {
  image: string;               // the main board's firmware image (URL)
  machine?: string;            // the main board's QEMU machine (default kiln-c5-mainboard)
  boards?: { machine: string; image: string; path: string; name?: string }[]; // the printer's other MCUs
  // a board on the printer's USB that keeps its flash (its whole one: `flash`), powered or unplugged
  usbBoard?: { machine: string; path: string; flash: Uint8Array; plugged: boolean };
  onUsbBoard?: (on: boolean) => void;       // its port came or went
  onAdxlState?: (json: string) => void;     // what Kiln's check of the accelerometer board found
  onAdxlFiles?: (files: DiskFiles) => void; // the printer's backup of its firmware, once written
  onScreenLog?: (title: string, line: string | null) => void; // a system job's output on the touchscreen (null: over)
  config: string;              // klippy's config, a path in the bundle
  bundle?: string;             // klippy's tree, a zip in public/klippy/ (default klippy.zip)
  packages?: string[];         // Pyodide packages beyond cffi and jinja2
  speed: number;               // printer seconds per wall second, at most (as fast as it goes when it can't)
  bridge?: boolean;            // serve klippy's API to a real Moonraker (server/bridge.py), when it runs
  hostname?: string;           // klippy's host name (what Moonraker and HelixScreen see)
  printerName?: string;        // the name Moonraker's clients show (bridged only)
  disk?: DiskFiles;            // back on after a power cut: the disk as the plug left it (disk.ts)
  peripherals?: Peripherals;   // the Peripherals card's: config and card reader
  files?: Record<string, string>; // files the page writes beside the printer's config (name: text)
  onTagWrite?: (tag: { uid: number[]; memory: Uint8Array }) => void; // klippy wrote the reader's tag
  onIfs?: (lanes: IfsLane[], head: boolean) => void; // the AD5X's IFS: its channels, twice a second
  onHubLanes?: (lanes: HubLane[], head: boolean) => void; // the LaneTag Hub's lanes, twice a second
  onVds?: (v: VdsView) => void; // the VDS dryer's chambers, twice a second
  onStage?: (s: string) => void;
  onKlippyLoad?: (here: number, host: number) => void; // klippy's load (klippyhost.js)
  onLog?: (s: string) => void;
  onResponse?: (s: string) => void;
  onStatus?: (st: Status) => void;
  onExit?: (r: string) => void;
  // the world (world.js): the toolhead board's events, the tool held, its log
  onWorld?: (w: { events: number[][]; tool: number; log: string[]; fans?: number[]; lanes?: boolean[] }) => void;
  onU1TagWrite?: (lane: number, tag: U1Tag) => void; // klippy wrote a U1 spool's tag
}

export interface Session {
  board: KilnBoard;            // the main board
  boards: Record<string, KilnBoard>; // every MCU, by machine name
  list: KilnBoard[];           // every MCU in order (several may share a machine: the U1's heads)
  gcode(line: string): void;
  addFile(name: string, text: string): void;  // into klippy's virtual_sdcard
  time(): number;              // the printer's time (s)
  setSpeed(speed: number): void;
  setPaused(paused: boolean): void;
  /** Charge klippy's work to the printer's clock as on this host ('t1', 'v400'), or not */
  setHost(host: string | null): void;
  /** The card reader plugged in or out (Peripherals) */
  plugReader(on: boolean): void;
  /** A tag laid on the card reader (null: taken off) */
  setTag(tag: { uid: number[]; memory: Uint8Array } | null): void;
  /** A USB camera plugged in or out (Peripherals) */
  setCamera(on: boolean): void;
  /** Grams on the scale: the LaneTag Bridge's and the Bluetooth one (Peripherals) */
  setWeight(grams: number): void;
  /** The Bluetooth scale switched on or off (Peripherals) */
  setBlePresent(on: boolean): void;
  /** The LaneTag Hub plugged in or out (Peripherals) */
  plugHub(on: boolean): void;
  /** A spool put in a hub lane (1-based, across its IFS units) or taken out */
  setHubSpool(lane: number, on: boolean): void;
  /** One of the hub's IFS units powered or not */
  setHubUnit(unit: number, on: boolean): void;
  /** The VDS dryer plugged in or out (Peripherals) */
  plugVds(on: boolean): void;
  /** A VDS chamber's fault (src/emu/vds.js FAULTS, '' none) */
  setVdsFault(chamber: number, fault: string): void;
  /** The room's humidity (%) around the VDS */
  setVdsRoom(rh: number): void;
  /** The VDS's clock against the printer's (1: real time) */
  setVdsRate(rate: number): void;
  setHat(on: boolean): void;
  /** The U1's build plate on the bed or taken off */
  setU1Plate(on: boolean): void;
  /** A U1 lane's spool: put in ('in'), taken out ('out'), run out ('end') */
  setU1Lane(lane: number, state: string): void;
  /** The tag on a U1 lane's spool (null: none) */
  setU1Tag(lane: number, tag: U1Tag | null): void;
  /** The AD5X's IFS: its cable in or out */
  plugIfs(on: boolean): void;
  /** ... powered or not */
  setIfsPower(on: boolean): void;
  /** ... something wrong with it (src/emu/ad5xifs.js IFS_FAULTS, '' none) */
  setIfsFault(fault: string): void;
  /** ... a spool into a channel (1-4), or run out there */
  setIfsSpool(lane: number, on: boolean): void;
  /** The USB board's cable in or out */
  plugUsbBoard(on: boolean): void;
  /** The USB board's flash as it is now */
  usbBoardFlash(): Uint8Array | null;
  /** Ask the printer's root agent for something (a file in its folder) */
  agentRequest(name: string): void;
  /** Pull the plug: the disk as it is (the session is dead after) */
  powerOff(): Promise<DiskFiles>;
}

export async function startSession(o: SessionOptions): Promise<Session> {
  if (!crossOriginIsolated) throw new Error('the page is not cross-origin isolated (COOP/COEP)');
  o.onStage?.('Starting the emulated board…');
  const qemuUrl = new URL(qemuJs(), location.href);
  const factory = (await import(/* @vite-ignore */ qemuUrl.href)).default;
  // one QEMU per MCU: the main board first, then the others
  const specs = [{ machine: o.machine ?? 'kiln-c5-mainboard', image: o.image, path: '/dev/kiln' }, ...(o.boards ?? [])];
  const all: { board: KilnBoard; path: string }[] = [];
  for (const spec of specs) {
    const firmware = await loadFirmware(spec.image);
    const bd: KilnBoard = await KilnBoard.boot({
      factory, firmware, flags: LOCKSTEP, machine: spec.machine, name: (spec as { name?: string }).name,
      instantiate: (imports: WebAssembly.Imports) =>
        WebAssembly.instantiateStreaming(fetch(new URL('qemu-system-arm.wasm', qemuUrl)), imports),
      log: (s: string) => console.log(`[${spec.machine}]`, s),
    });
    all.push({ board: bd, path: spec.path });
  }
  const board = all[0].board;
  let usbBoard: KilnBoard | null = null;
  if (o.usbBoard) {
    const { machine, flash, plugged } = o.usbBoard;
    usbBoard = await KilnBoard.boot({
      factory, firmware: flash, flags: LOCKSTEP, machine, keepsFlash: true,
      instantiate: (imports: WebAssembly.Imports) =>
        WebAssembly.instantiateStreaming(fetch(new URL('qemu-system-arm.wasm', qemuUrl)), imports),
      log: (s: string) => console.log(`[${machine}]`, s),
    });
    if (!plugged) usbBoard.power(false);
  }

  const worker = new Worker(new URL('./klippy.worker.ts', import.meta.url), { type: 'module' });
  const send = (m: ToWorker) => worker.postMessage(m);
  worker.onmessage = (e: MessageEvent<FromWorker>) => {
    const m = e.data;
    if (m.kind === 'stage') o.onStage?.(m.text);
    else if (m.kind === 'log') o.onLog?.(m.text);
    else if (m.kind === 'response') o.onResponse?.(m.text);
    else if (m.kind === 'status') o.onStatus?.(m.status);
    else if (m.kind === 'exit') o.onExit?.(m.result);
    else if (m.kind === 'world') o.onWorld?.(m);
    else if (m.kind === 'disk') onDisk?.(m.files);
    else if (m.kind === 'load') o.onKlippyLoad?.(m.here, m.host);
    else if (m.kind === 'reader-write') o.onTagWrite?.(m.tag);
    else if (m.kind === 'ifs') o.onIfs?.(m.lanes, m.head);
    else if (m.kind === 'hub-lanes') o.onHubLanes?.(m.lanes, m.head);
    else if (m.kind === 'vds') o.onVds?.(m.view);
    else if (m.kind === 'u1-tag-write') o.onU1TagWrite?.(m.lane, m.tag);
    else if (m.kind === 'usb-board') o.onUsbBoard?.(m.on);
    else if (m.kind === 'adxl-state') o.onAdxlState?.(m.json);
    else if (m.kind === 'adxl-files') o.onAdxlFiles?.(m.files);
    else if (m.kind === 'screen-log') o.onScreenLog?.(m.title, m.line);
  };
  let onDisk: ((f: DiskFiles) => void) | null = null;
  send({ kind: 'start', boards: all.map((b) => ({ memory: b.board.memory, base: b.board.base, path: b.path })),
         usbBoard: usbBoard && o.usbBoard ? { memory: usbBoard.memory, base: usbBoard.base, path: o.usbBoard.path, plugged: o.usbBoard.plugged } : undefined,
         config: o.config, speed: o.speed, origin: location.origin, bundle: o.bundle, packages: o.packages,
         bridge: o.bridge, hostname: o.hostname, printerName: o.printerName, disk: o.disk,
         peripherals: o.peripherals, files: o.files, prof: new URLSearchParams(location.search).has('prof') });
  return {
    board,
    boards: Object.fromEntries(specs.map((sp, i) => [sp.machine, all[i].board])),
    list: all.map((b) => b.board),
    gcode: (line) => send({ kind: 'gcode', line }),
    addFile: (name, text) => send({ kind: 'file', name, text }),
    time: () => board.parkTime() / 1e9,
    setSpeed: (speed) => send({ kind: 'speed', speed }),
    setPaused: (paused) => send({ kind: 'pause', paused }),
    setHost: (host) => send({ kind: 'host', host }),
    plugReader: (on) => send({ kind: 'reader-plug', on }),
    setTag: (tag) => send({ kind: 'reader-tag', tag }),
    setCamera: (on) => send({ kind: 'camera', on }),
    setWeight: (grams) => send({ kind: 'reader-weight', grams }),
    setBlePresent: (on) => send({ kind: 'ble-present', on }),
    plugHub: (on) => send({ kind: 'hub-plug', on }),
    setHubSpool: (lane, on) => send({ kind: 'hub-spool', lane, on }),
    setHubUnit: (unit, on) => send({ kind: 'hub-unit', unit, on }),
    plugVds: (on) => send({ kind: 'vds-plug', on }),
    setVdsFault: (chamber, fault) => send({ kind: 'vds-fault', chamber, fault }),
    setVdsRoom: (rh) => send({ kind: 'vds-room', rh }),
    setVdsRate: (rate) => send({ kind: 'vds-rate', rate }),
    setHat: (on) => send({ kind: 'hat', on }),
    setU1Plate: (on) => send({ kind: 'u1-plate', on }),
    setU1Lane: (lane, state) => send({ kind: 'u1-lane', lane, state }),
    setU1Tag: (lane, tag) => send({ kind: 'u1-tag', lane, tag }),
    plugIfs: (on) => send({ kind: 'ifs-plug', on }),
    setIfsPower: (on) => send({ kind: 'ifs-power', on }),
    setIfsFault: (fault) => send({ kind: 'ifs-fault', fault }),
    setIfsSpool: (lane, on) => send({ kind: 'ifs-spool', lane, on }),
    plugUsbBoard: (on) => { usbBoard?.power(on); },
    usbBoardFlash: () => (usbBoard as unknown as { flash?(): Uint8Array } | null)?.flash?.() ?? null,
    agentRequest: (name) => send({ kind: 'agent-request', name }),
    powerOff: () => new Promise((resolve) => {
      onDisk = (files) => { worker.terminate(); resolve(files); };
      send({ kind: 'power-off' });
    }),
  };
}
