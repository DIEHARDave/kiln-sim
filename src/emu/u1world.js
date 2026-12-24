// The Snapmaker U1 around its boards, in the browser: what
// server/u1/relay.py does natively. The main board's machine
// (qemu/hw/arm/kiln_u1.c) runs the docks, the feeders and the motion; its
// events become the toolhead boards' inputs, and the heads' extruder moves
// go back to the main board's feeders:
//   EV_TOOL (unit the head; value bit 0 active, bit 1 grab_valid): the
//     head's hall sensors, active PB1 and grab_valid PA3 (analog buttons)
//   EV_GAP (unit the head; value the gap under the nozzle, um): the head's
//     inductance coil (IN_VALUE unit 0 index 0)
//   EV_FILAMENT (unit the lane = the head; bit 0 filament at its switch):
//     the head's filament switch PA1
//   a head's EV_EXTRUDE (um its extruder moved): the main board's feeders,
//     IN_VALUE unit 1, index the head
//   EV_FAN (unit 0 the top cover's exhaust fan, 1 its inner fan; value
//     rpm): for the page. The cover itself: IN_VALUE unit 3 index 0; the
//     build plate: index 1
// Every board's events are read here: a ring nobody reads fills up.
//
// This file may be distributed under the terms of the GNU GPLv3 license.

const EV_TOOL = 10, EV_GAP = 11, EV_FILAMENT = 12, EV_EXTRUDE = 13, EV_FAN = 14;
const PRESSED = 0, IDLE = 3911 << 4;   // 16-bit levels (the board keeps 12)
const ACTIVE = [1, 1], GRAB_VALID = [0, 3], FILAMENT_SWITCH = [0, 1];
/** The toolheads' devices, e0-e3: their USB names on the printer (the SoC's
 *  hub ports 1.3, 1.4, 1.2, 1.1), as Snapmaker's printer.cfg has them */
export const U1_HEAD_PATHS = [3, 4, 2, 1].map((p) => `/dev/serial/by-path/platform-xhci-hcd.0.auto-usb-0:1.${p}:1.0`);
export const LANE_STATES = { out: 0, in: 1, loaded: 2, end: 3 };

export class U1World {
  /**
   * @param {object} o
   * @param {import('./kilnboard.js').KilnBoard} o.main  the main board
   * @param {import('./kilnboard.js').KilnBoard[]} o.heads  the toolhead boards, T0 first
   */
  constructor({ main, heads }) {
    this.main = main;
    this.heads = heads;
    this.tool = -1;          // the head on the carriage (EV_TOOL active), -1 none
    this.active = heads.map(() => false);
    this.lanes = heads.map(() => false); // filament at each head's switch
    this.lines = { MAIN_MCU_POWER: true, HEAD_MCU_POWER: true }; // lava_io's: the supplies on from the plug
    this.log = [];
    this.fans = [0, 0];      // the top cover's fans (rpm): exhaust, inner
  }

  /** Before each run of the boards: the events since the last, through */
  update() {
    for (const [, type, unit, , value] of this.main.readEvents()) {
      if (type === EV_FAN) { this.fans[unit] = value; continue; }
      const head = this.heads[unit];
      if (!head) continue;
      if (type === EV_TOOL) {
        const active = !!(value & 1);
        head.setAnalog(ACTIVE[0], ACTIVE[1], active ? PRESSED : IDLE);
        head.setAnalog(GRAB_VALID[0], GRAB_VALID[1], value & 2 ? PRESSED : IDLE);
        if (active !== this.active[unit]) {
          this.active[unit] = active;
          this.tool = this.active.indexOf(true);
          this.log.push(`head ${unit} ${active ? 'on the carriage' : 'off the carriage'}`);
        }
      } else if (type === EV_GAP) {
        head.setValue(0, 0, value);
      } else if (type === EV_FILAMENT) {
        const at = !!(value & 1);
        head.setAnalog(FILAMENT_SWITCH[0], FILAMENT_SWITCH[1], at ? PRESSED : IDLE);
        if (at !== this.lanes[unit]) this.log.push(`lane ${unit} ${at ? 'at' : 'clear of'} the switch`);
        this.lanes[unit] = at;
      }
    }
    this.heads.forEach((h, i) => {
      for (const [, type, , , value] of h.readEvents())
        if (type === EV_EXTRUDE) this.main.setValue(1, i, value);
    });
  }

  /** A lane's filament: 'out' none, 'in' put in at the feeder's port,
   *  'loaded' to the nozzle, 'end' the spool run out (its end at the port) */
  setLane(lane, state) {
    this.main.setValue(2, lane, LANE_STATES[state]);
  }

  /** The top cover (Snapmaker's purifier) on the printer or not: the main
   *  board senses it (PA7), its fans run only with it */
  setHat(on) {
    this.main.setValue(3, 0, on ? 1 : 0);
  }

  /** The build plate on the bed or taken off: the coil probes the plate,
   *  or the bare bed and its calibration hole (kiln_u1.c bed_gap) */
  setPlate(on) {
    this.main.setValue(3, 1, on ? 1 : 0);
  }

  /** lava_io, the SoC's GPIO tool, as Snapmaker's klippy runs it (at every
   *  start: MAIN_MCU_POWER 0 then 1, HEAD_MCU_POWER 0 then 1 with the heads'
   *  BOOT lines set; HEAD_MCU_POWER 0 on a heater or MCU fault). The supplies
   *  switch the boards off and on; the BOOT lines are kept, not modeled */
  lavaIo(name, value) {
    const on = Number(value) !== 0;
    if (this.lines[name] === on) return;
    this.lines[name] = on;
    if (name === 'MAIN_MCU_POWER') this.main.power(on);
    else if (name === 'HEAD_MCU_POWER') for (const h of this.heads) h.power(on);
    this.log.push(`lava_io ${name}=${on ? 1 : 0}`);
  }

  heldTool() { return this.tool; }
}
