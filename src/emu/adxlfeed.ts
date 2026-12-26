// The FLSun V400's accelerometer (an ADXL345 on its own USB board: emulated,
// qemu/hw/arm/kiln_adxl.c, or Klipper's code in WebAssembly,
// mcu/board/sim_adxl345.c) on the effector: what it
// feels is the effector's acceleration, from the carriages' heights the
// main board publishes (delta kinematics), plus gravity. Brought up to date
// before each run of the boards (klippyhost.js world.update, every 2 ms of
// the printer's clock), so it follows the moves up to about 250 Hz:
// enough for Klipper's resonance tests (5-133 Hz by default).
//
// This file may be distributed under the terms of the GNU GPLv3 license.

import { effector } from '../sim/delta';
import type { DeltaGeometry } from '../sim/profiles';

const G = 9.80665;
// Klipper's adxl345.py scales (at full resolution): m/s^2 per LSB
const SCALE_XY = 0.003774 * G, SCALE_Z = 0.003906 * G;
// where the chip's board shows up: a Klipper USB board's by-id name
export const ADXL_PATH = '/dev/serial/by-id/usb-Klipper_stm32f103xe_45AF313336340F0036343231-if00';

interface MainBoard { motorAngles(n: number): number[]; parkTime(): number }
interface AccelBoard { setAccel(x: number, y: number, z: number): void }

/** The emulated board's chip: its three axes as inputs, when they change */
export function chipOn(board: { setValue(unit: number, index: number, value: number): boolean }): AccelBoard {
  const last = [0, 0, 256]; // the machine's own start: at rest, 1 g on Z
  return {
    setAccel(...axes) {
      axes.forEach((v, i) => { if (v !== last[i] && board.setValue(0, i, v)) last[i] = v; });
    },
  };
}

export class AdxlFeed {
  private hist: { t: number; p: number[] }[] = [];

  constructor(private main: MainBoard, private chip: AccelBoard, private delta: DeltaGeometry,
              private other?: { update(): void }) {}

  update(): void {
    this.other?.update();
    const t = this.main.parkTime() / 1e9;
    const h = this.main.motorAngles(3);
    const p = h[0] || h[1] || h[2] ? effector(this.delta, h) : null;
    if (!p) return;
    const last = this.hist[this.hist.length - 1];
    if (last && t - last.t < 1e-4) return; // no time passed
    this.hist.push({ t, p: [p[0], p[1], p[2]] });
    if (this.hist.length > 3) this.hist.shift();
    let a = [0, 0, 0];
    if (this.hist.length === 3) {
      const [p0, p1, p2] = this.hist;
      const v1 = p1.p.map((x, i) => (x - p0.p[i]) / (p1.t - p0.t));
      const v2 = p2.p.map((x, i) => (x - p1.p[i]) / (p2.t - p1.t));
      // mm/s^2 at the middle sample, in m/s^2
      a = v2.map((v, i) => ((v - v1[i]) / ((p2.t - p0.t) / 2)) / 1000);
      // a pause in the clock (a held simulation): no jolt from it
      if (p2.t - p0.t > 0.05) a = [0, 0, 0];
    }
    const lsb = (v: number, s: number) => Math.max(-4096, Math.min(4095, Math.round(v / s)));
    this.chip.setAccel(lsb(a[0], SCALE_XY), lsb(a[1], SCALE_XY), lsb(a[2] + G, SCALE_Z));
  }
}
