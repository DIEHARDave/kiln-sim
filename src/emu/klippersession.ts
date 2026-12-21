// Start the Creator 5 Pro on Klipper's own MCU code (klipper.worker.ts):
// its boards, klippy and the printer around them, all in one worker. No
// SharedArrayBuffer: it runs on any page, cross-origin isolated or not,
// in a browser with JSPI (klippy's greenlets suspend through it).
//
// Copyright (C) 2026  Hunter Laux
// This file may be distributed under the terms of the GNU GPLv3 license.

import type { FromKlipper, ToKlipper } from './klipper.worker';
import type { Status } from '../sim/moonraker';

export interface KlipperSessionOptions {
  pyodide: string;             // where Pyodide is served (URL, ending in /)
  speed: number;               // printer seconds per wall second, at most (as fast as it goes when it can't)
  motors?: 'demo' | 'foc';     // the main board: ideal motors (default) or SimpleFOC and stage C on a motor plant
  plantModel?: boolean;        // foc: the plant as Kiln's own model instead of the fast one
  onStage?: (s: string) => void;
  onLog?: (s: string) => void;
  onResponse?: (s: string) => void;
  onStatus?: (st: Status) => void;
  onExit?: (r: string) => void;
  onWorld?: (w: Extract<FromKlipper, { kind: 'world' }>) => void;
}

export interface KlipperSession {
  gcode(line: string): void;
  addFile(name: string, text: string): void;  // into klippy's virtual_sdcard
  setSpeed(speed: number): void;
}

/** Can this browser run it? (klippy needs JSPI: WebAssembly.Suspending) */
export function klipperSupported(): boolean {
  return typeof WebAssembly !== 'undefined' && 'Suspending' in WebAssembly && 'promising' in WebAssembly;
}

export function startKlipperSession(o: KlipperSessionOptions): KlipperSession {
  const worker = new Worker(new URL('./klipper.worker.ts', import.meta.url), { type: 'module' });
  const send = (m: ToKlipper) => worker.postMessage(m);
  worker.onmessage = (e: MessageEvent<FromKlipper>) => {
    const m = e.data;
    if (m.kind === 'stage') o.onStage?.(m.text);
    else if (m.kind === 'log') o.onLog?.(m.text);
    else if (m.kind === 'response') o.onResponse?.(m.text);
    else if (m.kind === 'status') o.onStatus?.(m.status);
    else if (m.kind === 'exit') o.onExit?.(m.result);
    else if (m.kind === 'world') o.onWorld?.(m);
  };
  worker.onerror = (e) => o.onExit?.(`could not start: ${e.message}`);
  send({ kind: 'start', pyodide: o.pyodide, speed: o.speed, motors: o.motors ?? 'demo', plantModel: !!o.plantModel });
  return {
    gcode: (line) => send({ kind: 'gcode', line }),
    addFile: (name, text) => send({ kind: 'file', name, text }),
    setSpeed: (speed) => send({ kind: 'speed', speed }),
  };
}
