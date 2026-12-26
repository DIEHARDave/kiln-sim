// The Peripherals card: what is plugged into the printer's host besides
// its boards. So far a card reader: a PN532 NFC reader on a USB-serial
// adapter (src/emu/pn532.js), read by LaneTag for Klipper (lanetag-
// klipper, Kiln OS's lanetag_klipper plugin, as it is: py/kiln_lanetag.py),
// or a LaneTag Bridge (lanetag-bridge: a PN532 and a scale on USB, the
// same emulator with the bridge's own commands) and the weight on its
// scale, and a tag to lay on it. Adding the reader puts the plugin's section in
// the printer's config (kiln-sim-peripherals.cfg), so it restarts the
// printer; plugging it in and out and the tag are live. And a LaneTag Hub (lanetag-hub: its
// firmware's own multiplexer, src/emu/lanetag_hub.js) with two Flashforge
// IFS units behind it, set up as on a real T1: AFC with the hub's AFC_IFS
// unit and the [ifs] module (lanetag-hub-klipper), the T1's runout switch
// as the toolhead sensor. Adding it restarts the printer; plugging it in
// and out, powering its units and putting spools in its lanes are live.
// The AD5X's IFS (src/emu/ad5xifs.js) is part of the printer: its cable, its
// power, its spools and its faults, all live.
// And the delta's level switch (its Z probe) plugged in or not: unplugged,
// Kiln OS's config turns probing off as a printer without one has it
// (_KILN_PROBE enabled: False, in kiln-sim-peripherals.cfg as local.cfg
// would): probe moves and new meshes are refused and PRINT_START prints on
// the saved default mesh. It changes the config, so it restarts the printer.
// And on the V400, a Bluetooth kitchen scale (a Renpho ES-SNG01,
// src/emu/blescale.js) that LaneTag for Klipper reads with the pad's own
// Bluetooth (its lanetag/bluetooth_scale.py, the radio being py/kiln_ble.py
// here), and which kernel the pad runs: mainline has Bluetooth, FLSun's 4.9
// none. Both restart the printer; switching the scale on and off and the
// weight on its pan are live.
// The Add-ons card (addonsCard, same saved state): Kiln OS plugins. Sleigh the Demons
// (kilnos-labs/kiln-sleigh, plugin "sleigh"), its macros (plugin.cfg) in
// the printer's config, its Moonraker part and its game in server/ (the
// game takes the Screen card while it runs: src/sleighscreen.ts). Adding it
// restarts the printer.
//
// This file may be distributed under the terms of the GNU GPLv3 license.

import type { Card } from './cards';
import { ntag215, openspoolNdef, uidFor } from './emu/pn532.js';
import { store, stored } from './storage';

export interface PeripheralState {
  reader: boolean;          // the card reader is part of this printer (its plugin configured)
  bridge: boolean;          // ... and it is a LaneTag Bridge (USB, with a scale), not a PN532 on a USB-serial adapter
  weight: number;           // grams on the bridge's scale
  plugged: boolean;         // ... and plugged in
  tag: string | null;       // the tag on it (TAGS' id)
  written: Record<string, string>; // TAGS' id -> what klippy wrote on that tag: its memory, in hex
  camera: boolean;          // a USB camera plugged in
  hub: boolean;             // a LaneTag Hub is part of this printer (AFC and [ifs] configured)
  hubPlugged: boolean;      // ... and plugged in
  hubSpools: number[];      // each IFS unit's spools (bit n = channel n+1)
  hubPowered: boolean[];    // each IFS unit powered
  probe: boolean;           // the level switch (Z probe) plugged in (PROBE_PRINTERS)
  ble: boolean;             // a Bluetooth scale near the printer (BLE_PRINTERS)
  adxl: boolean;            // the accelerometer board plugged in (ADXL_PRINTERS)
  adxlPlugged: boolean;     // ... its USB cable in (the emulated board)
  blePresent: boolean;      // ... switched on
  kernel: string;           // the pad's kernel: 'mainline' (Bluetooth) or 'flsun' (4.9, none)
  vds: boolean;             // a Flashforge VDS dryer is part of this printer (ff-vds configured)
  vdsPlugged: boolean;      // ... and plugged in
  vdsRoom: number;          // the room's humidity (%), where an idle chamber creeps back to
  vdsFast: boolean;         // the dryer's clock at 60x the printer's (an 8 h run in 8 min)
  vdsFaults: string[];      // each chamber's fault (src/emu/vds.js FAULTS, '' none)
  sleigh: boolean;          // the plugin Sleigh the Demons installed (SLEIGH_PRINTERS)
  hat: boolean;             // the top cover on the printer (HAT_PRINTERS)
  purgeBin: boolean;        // the owner's purge bin and wiper pad under the docks (PURGE_PRINTERS)
  plate: boolean;           // the U1's build plate on the bed (off for its XYZ offset calibration)
  u1Lanes: string[];        // the U1's lanes (T0-T3): 'loaded' (to the head), 'in' (at the port), 'out'
  u1Tags: (string | null)[]; // the tag on each lane's spool: U1_TAGS' id, 'dump' (u1Dumps), null none
  u1Dumps: (string | null)[]; // a tag dump file per lane (base64: 1024 bytes MIFARE Classic 1K, 540 NTAG215)
  u1Detect: string;         // who reads the U1's spool tags on Kiln OS: 'snapmaker' the printer's own reader, 'lanetag' LaneTag for Klipper
  ifsPlugged: boolean;      // the AD5X's IFS: its cable in (IFS_PRINTERS)
  ifsPowered: boolean;      // ... on
  ifsSpools: number;        // ... a spool on channel n+1: bit n
  ifsFault: string;         // ... what is wrong with it (src/emu/ad5xifs.js IFS_FAULTS, '' nothing)
}
/** A tag on a U1 spool, as the reader chips' model takes it (py/u1/host/spidev.py) */
export interface U1Tag { id: string; kind: 'm1' | 'ntag'; uid: number[]; memory: Uint8Array }
export interface TagImage { uid: number[]; memory: Uint8Array }

export const READER_PATH = '/dev/ttyUSB0';
/** The card reader's port: a LaneTag Bridge is a USB CDC device, after the hub's */
export function readerPath(s: PeripheralState): string {
  return !s.bridge ? READER_PATH : s.hub ? '/dev/ttyACM1' : '/dev/ttyACM0';
}
export const HUB_PATH = '/dev/ttyACM0';
/**
 * The camera's stream in `img` only while it is on screen: an open stream
 * keeps server/'s camera "watched", and the page renders the chamber
 * often only then (main.ts cameraFeed). Returns a refresh, for when `on`
 * changes; no picture yet (the first frames, or server/'s camera
 * restarting): tried again in 2 s.
 */
function whileShown(img: HTMLImageElement, on: () => boolean): () => void {
  let shown = false;
  const refresh = () => {
    const want = on() && shown;
    if (want && !img.getAttribute('src')) img.src = `/kiln-camera/webcam/stream?t=${Date.now()}`;
    else if (!want && img.getAttribute('src')) img.removeAttribute('src');
  };
  new IntersectionObserver((es) => { shown = es[es.length - 1].isIntersecting; refresh(); }).observe(img);
  img.addEventListener('error', () => { img.removeAttribute('src'); setTimeout(refresh, 2000); });
  return refresh;
}

// the LaneTag card reader and Bridge are on every printer's card
// (lanetag_klipper runs on all of them)
// the Flashforge VDS dryer, on every printer: the Creator 5 has its socket
// (/dev/ttyS3, the UART its stock screen drives it on); elsewhere a USB to
// RS-485 adapter (a CH340: /dev/ttyUSB*, after the card reader's PN532 adapter)
export const VDS_PRINTERS = ['creator5pro', 'ad5x', 'flsunt1', 'flsunv400', 'u1'];
// the VDS is official only where the printer has its socket (the Creator 5);
// on a USB to RS-485 adapter it is a third-party peripheral, the AD5X's too
const VDS_OFFICIAL = ['creator5pro'];
export function vdsPath(s: PeripheralState, printer: string): string {
  return printer === 'creator5pro' ? '/dev/ttyS3' : s.reader && !s.bridge ? '/dev/ttyUSB1' : '/dev/ttyUSB0';
}
const VDS_FAULTS: [string, string][] = [['', 'None'], ['humidity', 'Humidity sensor'], ['thermistor', 'Thermistor'],
  ['temperature', 'Temperature'], ['fan', 'Fan']];
export const HUB_UNITS = 2; // as py/stage.sh sets AFC's lanes up (HUB_UNITS)
// where the hub's AFC is set up as on the real printer (FLSUN_AFC: the T1,
// its runout switch on PE7)
export const HUB_PRINTERS = ['flsunt1'];
// printers with an IFS of their own on their own port (the AD5X's, src/emu/
// ad5xifs.js, Kiln OS's ifs.py on it)
export const IFS_PRINTERS = ['ad5x'];
const IFS_PATH = '/dev/ad5x-ifs';
const IFS_READY = 5; // src/emu/ad5xifs.js STATE_READY
const IFS_FAULTS: [string, string][] = [['', 'No fault'], ...[1, 2, 3, 4].map((n): [string, string] => [`jam${n}`, `Channel ${n} jams`]),
  ['home', 'Can\'t home']];
const HUB_SPOOLS = [0b1011, 0b0110]; // a new hub's: lanes 1, 2, 4, 6, 7
// printers whose Kiln config has the probe guard (_KILN_PROBE, klipper/
// flsun/flsun.cfg), and those whose level switch starts unplugged here (the
// V400 this simulator is checked against has none fitted)
// (the T1's is standard, fitted on every one: no row, always plugged in)
export const PROBE_PRINTERS = ['flsunv400'];
const PROBE_UNPLUGGED = ['flsunv400'];
// printers whose host has Bluetooth the simulator knows: the V400's Speeder
// Pad (under the mainline kernel), with these kernel releases
export const BLE_PRINTERS = ['flsunv400'];
// printers with an accelerometer board to plug in: the V400's ADXL345 sits on
// a USB board of its own (an STM32F103 running Klipper, the chip on SPI1,
// PA4 its chip select), not on the mainboard. With a dump of FLSun's
// firmware (src/adxlflash.ts) the board is emulated: Kiln OS checks it at
// start, offers its own firmware and flashes it, as on the printer. Without
// one it is Klipper's code in WebAssembly (mcu/build.sh adxl), set up below
export const ADXL_PRINTERS = ['flsunv400'];
// where klippy opens it (src/emu/adxlfeed.ts ADXL_PATH)
export const ADXL_SERIAL = '/dev/serial/by-id/usb-Klipper_stm32f103xe_45AF313336340F0036343231-if00';
// Sleigh the Demons: an 800x480 game (the AD5X's screen; the Creator 5's is
// the same size). The AD5X here has no klippy to run its macros
export const SLEIGH_PRINTERS = ['creator5pro', 'ad5x'];
// The printers with an owner's purge bin and wiper pad on the model (the
// Creator 5's, under the docks: src/view/creator5.ts buildPurgeWiper);
// drawing only, no config
export const PURGE_PRINTERS = ['creator5pro'];
// The Snapmaker U1's top cover: a clear hood over the rim with its own
// airflow, a recirculation fan through a three-stage filter (G3 pre-filter,
// coconut-shell activated carbon, H12 HEPA) and an exhaust fan out of the
// back. Snapmaker's klippy ([purifier]) senses it on the main board and runs
// both fans; put on or taken off live, no restart. The U1 runs its maker's
// klippy, so the cover is its only row here
export const HAT_PRINTERS = ['u1'];
const KERNELS: Record<string, string> = { mainline: '7.3.0-kiln-v400', flsun: '4.9.191' };

// Spools' tags as their makers' writers leave them (OpenSpool), and a
// blank one for NFC_WRITE
export const TAGS: { id: string; label: string; spool?: Record<string, string | number> }[] = [
  { id: 'pla-red', label: 'PLA red (OpenSpool)',
    spool: { type: 'PLA', color_hex: 'E53935', brand: 'Generic', min_temp: 190, max_temp: 220, bed_min_temp: 50, bed_max_temp: 60, weight: 1000 } },
  { id: 'petg-black', label: 'PETG black (OpenSpool)',
    spool: { type: 'PETG', color_hex: '1A1A1A', brand: 'Generic', min_temp: 230, max_temp: 250, bed_min_temp: 70, bed_max_temp: 80, weight: 1000 } },
  { id: 'pla-silk-gold', label: 'PLA Silk gold (OpenSpool)',
    spool: { type: 'PLA', subtype: 'Silk', color_hex: 'D4AF37', brand: 'Generic', min_temp: 200, max_temp: 230, bed_min_temp: 50, bed_max_temp: 60, weight: 1000 } },
  { id: 'pla-yellow', label: 'PLA yellow (OpenSpool)',
    spool: { type: 'PLA', color_hex: 'F4C21B', brand: 'Generic', min_temp: 190, max_temp: 220, bed_min_temp: 50, bed_max_temp: 60, weight: 1000 } },
  { id: 'pla-white', label: 'PLA white (OpenSpool)',
    spool: { type: 'PLA', color_hex: 'F1EFE8', brand: 'Generic', min_temp: 190, max_temp: 220, bed_min_temp: 50, bed_max_temp: 60, weight: 1000 } },
  { id: 'blank', label: 'Blank NTAG215 (for NFC_WRITE)' },
];

// The U1's spools: its RFID reader reads MIFARE Classic 1K tags (Snapmaker's
// own, signed with Snapmaker's key: no tag made here passes that check, only
// a dump of a real one); LaneTag for Klipper also NTAG215 with OpenSpool
// Snapmaker's own spool tags, as their layout goes (MIFARE Classic 1K, keys
// from the UID by HKDF: the trailers left blank, py/u1/host/spidev.py fills
// them in). Made here, so not RSA-signed as Snapmaker's are: LaneTag decodes
// them without the signature; Snapmaker's own reader wants it
const SM_TAGS: { id: string; label: string; type: number; sub: number; colors: number[]; nozzle: [number, number]; bed: number }[] = [
  { id: 'sm-pla-white', label: 'Snapmaker PLA Basic white', type: 1, sub: 1, colors: [0xf2f2ee], nozzle: [190, 230], bed: 60 },
  { id: 'sm-petg-blue', label: 'Snapmaker PETG Basic blue', type: 2, sub: 1, colors: [0x1f5fbf], nozzle: [230, 260], bed: 70 },
  { id: 'sm-pla-silk', label: 'Snapmaker PLA Silk gold/silver', type: 1, sub: 4, colors: [0xd4a017, 0xc0c0c0], nozzle: [200, 230], bed: 60 },
  { id: 'sm-tpu-black', label: 'Snapmaker TPU 95A black', type: 4, sub: 7, colors: [0x18181a], nozzle: [210, 240], bed: 45 },
];
/** A Snapmaker tag's memory: UID block, brand, type, colors, temperatures */
function smTagMemory(t: (typeof SM_TAGS)[number], uid: number[]): Uint8Array {
  const m = new Uint8Array(1024);
  const le = (pos: number, v: number, n: number) => { for (let i = 0; i < n; i++) m[pos + i] = (v >> (8 * i)) & 0xff; };
  const ascii = (pos: number, s: string) => m.set([...s].map((c) => c.charCodeAt(0)), pos);
  m.set([...uid, uid[0] ^ uid[1] ^ uid[2] ^ uid[3], 0x08, 0x04, 0x00], 0);
  ascii(16, 'Snapmaker');
  le(66, t.type, 2); le(68, t.sub, 2);
  m[72] = t.colors.length; m[73] = 0;     // alpha: 0xFF minus this
  t.colors.forEach((c, i) => m.set([(c >> 16) & 0xff, (c >> 8) & 0xff, c & 0xff], 80 + i * 3));
  le(96, 900000 + SM_TAGS.indexOf(t), 4); // the SKU
  le(128, 175, 2); le(130, 1000, 2);      // 1.75 mm, 1000 g
  le(144, 55, 2); le(146, 8, 2);          // drying: 55 C, 8 h
  le(148, t.nozzle[1], 2); le(150, t.nozzle[0], 2); le(154, t.bed, 2);
  ascii(160, '20261201');
  return m;
}

export const U1_TAGS: { id: string; label: string }[] = [
  ...TAGS.filter((t) => t.spool).map((t) => ({ id: t.id, label: `${t.label.split(' (')[0]} (OpenSpool NTAG215)` })),
  ...SM_TAGS.map((t) => ({ id: t.id, label: `${t.label} (Snapmaker MIFARE, unsigned)` })),
  { id: 'm1-other', label: 'MIFARE Classic, not Snapmaker\'s (factory keys)' },
  { id: 'dump', label: 'Tag dump file (.bin)' },
];
const U1_COLORS = [0x1d1e21, 0xf4c21b, 0xf1efe8, 0xe0262a]; // the model's spools (src/view/u1.ts)
const U1_DEFAULT_TAGS = ['petg-black', 'pla-yellow', 'pla-white', 'pla-red'];
const fromB64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

/** The tag on a U1 lane's spool, null none (or no spool) */
export function u1TagImage(s: PeripheralState, lane: number): U1Tag | null {
  const id = s.u1Tags[lane];
  if (!id || s.u1Lanes[lane] === 'out') return null;
  if (id === 'dump') {
    const b = s.u1Dumps[lane];
    if (!b) return null;
    const m = fromB64(b);
    return m.length === 1024 ? { id: `dump-${lane}`, kind: 'm1', uid: Array.from(m.slice(0, 4)), memory: m }
      : { id: `dump-${lane}`, kind: 'ntag', uid: [...m.slice(0, 3), ...m.slice(4, 8)], memory: m };
  }
  const sm = SM_TAGS.find((t) => t.id === id);
  if (sm) {
    const uid = uidFor(`${id}-${lane}`).slice(1, 5);
    return { id: `${id}-${lane}`, kind: 'm1', uid, memory: smTagMemory(sm, uid) };
  }
  if (id === 'm1-other') {
    // a MIFARE Classic 1K as it comes: block 0 the UID, its BCC, SAK 08, ATQA 0400;
    // every trailer the factory's (keys FF..FF, access FF0780)
    const uid = uidFor(`${id}-${lane}`).slice(1, 5);
    const m = new Uint8Array(1024);
    m.set([...uid, uid[0] ^ uid[1] ^ uid[2] ^ uid[3], 0x08, 0x04, 0x00], 0);
    for (let sec = 0; sec < 16; sec++) m.set([...Array(6).fill(0xff), 0xff, 0x07, 0x80, 0x69, ...Array(6).fill(0xff)], sec * 64 + 48);
    return { id: `${id}-${lane}`, kind: 'm1', uid, memory: m };
  }
  const t = tagImage(id);
  return t ? { id, kind: 'ntag', uid: t.uid, memory: t.memory } : null;
}
/** The U1's lanes and tags at power on (the worker's peripherals.u1) */
export function u1Setup(s: PeripheralState, printer: string) {
  return HAT_PRINTERS.includes(printer) ? { lanes: s.u1Lanes.slice(), tags: [0, 1, 2, 3].map((i) => u1TagImage(s, i)), plate: s.plate } : undefined;
}
/** The model's spools: a lane's spool in its tag's color (the model's own without one), null none */
export function u1SpoolColors(s: PeripheralState): (number | null)[] {
  return [0, 1, 2, 3].map((i) => {
    if (s.u1Lanes[i] === 'out') return null;
    const sm = SM_TAGS.find((t) => t.id === s.u1Tags[i]);
    if (sm) return sm.colors[0];
    const hex = TAGS.find((t) => t.id === s.u1Tags[i])?.spool?.color_hex;
    return typeof hex === 'string' ? parseInt(hex, 16) : U1_COLORS[i];
  });
}

const key = (printer: string) => `kiln-sim.peripherals.${printer}`;

export function loadPeripherals(printer: string): PeripheralState {
  let s: Record<string, unknown> = {};
  try {
    s = JSON.parse(stored(key(printer)) ?? '{}') ?? {};
  } catch { /* nothing saved, or not ours: the defaults */ }
  const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
  const spools = Array.isArray(s.hubSpools) ? s.hubSpools : HUB_SPOOLS;
  const powered = list(s.hubPowered), faults = list(s.vdsFaults), lanes = list(s.u1Lanes), dumps = list(s.u1Dumps);
  const text = (v: unknown): string | null => (typeof v === 'string' ? v : null);
  return {
    reader: !!s.reader, bridge: !!s.bridge, weight: Math.max(0, Number(s.weight) || 0), plugged: s.plugged !== false,
    tag: text(s.tag), written: writtenTags(s.written),
    camera: typeof s.camera === 'boolean' ? s.camera : HAT_PRINTERS.includes(printer), hub: !!s.hub, hubPlugged: s.hubPlugged !== false,
    hubSpools: Array.from({ length: HUB_UNITS }, (_, i) => (Number(spools[i]) || 0) & 15),
    hubPowered: Array.from({ length: HUB_UNITS }, (_, i) => powered[i] !== false),
    probe: typeof s.probe === 'boolean' ? s.probe : !PROBE_UNPLUGGED.includes(printer),
    adxl: !!s.adxl, adxlPlugged: s.adxlPlugged !== false, ble: !!s.ble, blePresent: s.blePresent !== false, kernel: s.kernel === 'flsun' ? 'flsun' : 'mainline',
    vds: !!s.vds, vdsPlugged: s.vdsPlugged !== false, vdsRoom: Number(s.vdsRoom) || 45, vdsFast: !!s.vdsFast,
    vdsFaults: [0, 1].map((i) => text(faults[i]) ?? ''),
    sleigh: !!s.sleigh, hat: !!s.hat, plate: s.plate !== false, purgeBin: s.purgeBin !== false,
    u1Lanes: [0, 1, 2, 3].map((i) => (['loaded', 'in', 'out'].includes(lanes[i] as string) ? lanes[i] as string : 'loaded')),
    u1Tags: [0, 1, 2, 3].map((i) => (Array.isArray(s.u1Tags) ? text(s.u1Tags[i]) : U1_DEFAULT_TAGS[i])),
    u1Dumps: [0, 1, 2, 3].map((i) => text(dumps[i])),
    u1Detect: s.u1Detect === 'lanetag' ? 'lanetag' : 'snapmaker',
    ifsPlugged: s.ifsPlugged !== false, ifsPowered: s.ifsPowered !== false,
    ifsSpools: typeof s.ifsSpools === 'number' ? s.ifsSpools & 15 : 0b0111, // new: channels 1 to 3
    ifsFault: typeof s.ifsFault === 'string' ? s.ifsFault : '',
  };
}
const TAG_BYTES = ntag215(uidFor(''), []).length;
function writtenTags(v: unknown): Record<string, string> {
  return Object.fromEntries(Object.entries(v ?? {}).filter(([id, hex]) => TAGS.some((t) => t.id === id)
    && typeof hex === 'string' && hex.length === TAG_BYTES * 2 && /^[0-9a-f]*$/.test(hex)));
}
function save(printer: string, s: PeripheralState): void {
  store(key(printer), JSON.stringify(s));
}

/** The VDS's part of kiln-sim-peripherals.cfg (none: []) */
function vdsConfig(s: PeripheralState, printer: string): string[] {
  return !s.vds || !VDS_PRINTERS.includes(printer) ? [] : [
    printer === 'creator5pro' ? '# The page\'s Peripherals card: a Flashforge VDS dryer in the printer\'s VDS socket'
      : '# The page\'s Peripherals card: a Flashforge VDS dryer on a USB to RS-485 adapter',
    '# (src/emu/vds.js), run by ff-vds (py/kiln_ffvds.py); its ff-vds.cfg as it is',
    '[ff_vds]',
    `serial: ${vdsPath(s, printer)}`,
    '',
    '[temperature_sensor VDS_A]',
    'sensor_type: ff_vds',
    'vds_chamber: A',
    '',
    '[temperature_sensor VDS_B]',
    'sensor_type: ff_vds',
    'vds_chamber: B',
    '',
  ];
}

/** kiln-sim-peripherals.cfg for these peripherals ('' : none) */
export function peripheralsConfig(s: PeripheralState, printer: string, adxlEmulated = false): string {
  const out: string[] = [];
  // the maker's own klippy: its printer.cfg has the cover's [purifier]
  // already. On Kiln OS (its printer.cfg includes this file,
  // py/u1/stage_u1_kiln.sh), Filament Detection "LaneTag for Klipper"
  if (HAT_PRINTERS.includes(printer)) return [...(s.u1Detect !== 'lanetag' ? [] : [
    '# The page\'s Peripherals card: Filament Detection "LaneTag for Klipper"',
    '# the printer\'s own reader off',
    '[fm175xx_reader]',
    'enabled: False',
    '',
    '# LaneTag for Klipper reads the heads\' slots (its snapmaker_u1 platform,',
    '# py/u1/stage_u1_kiln.sh); no Spoolman here',
    '[lanetag_klipper]',
    'spoolman: False',
    '',
  ]), ...vdsConfig(s, printer)].join('\n');
  if (!s.reader && s.ble && BLE_PRINTERS.includes(printer)) out.push(
    '# The page\'s Peripherals card: no card reader, a Bluetooth scale read with',
    '# the printer\'s own Bluetooth (src/emu/blescale.js, py/kiln_ble.py)',
    '[lanetag_klipper]',
    '# no Spoolman here: spools in Moonraker\'s database',
    'spoolman: False',
    '',
  );
  if (s.reader) out.push(
    s.bridge ? '# The page\'s Peripherals card: a LaneTag Bridge with a scale (src/emu/pn532.js)'
      : '# The page\'s Peripherals card: a PN532 card reader (src/emu/pn532.js)',
    '[lanetag_klipper]',
    // the bridge is a PN532 to the plugin, which finds its scale itself
    'reader: pn532',
    `device: ${readerPath(s)}`,
    '# no Spoolman here: spools in Moonraker\'s database',
    'spoolman: False',
    '',
  );
  if (s.hub && HUB_PRINTERS.includes(printer)) out.push(
    `# The page's Peripherals card: a LaneTag Hub with ${HUB_UNITS} IFS units`,
    '# (src/emu/lanetag_hub.js) on its port, AFC as on a real T1 (py/stage.sh)',
    '[include kiln-flsun/afc-hub/flsun_afc.cfg]',
    '[include kiln-flsun/afc-hub/lanetag_hub_ifs.cfg]',
    '[include kiln-flsun/afc-hub/AFC/*.cfg]',
    '',
  );
  out.push(...vdsConfig(s, printer));
  if (s.adxl && !adxlEmulated && ADXL_PRINTERS.includes(printer)) out.push(
    '# The page\'s Peripherals card: the accelerometer board plugged in, set up as',
    '# FLSun\'s adxl345.cfg has it (Kiln\'s flsunv400.cfg leaves it to printer.cfg)',
    '[mcu adxl345Mcu]',
    `serial: ${ADXL_SERIAL}`,
    '',
    '[adxl345]',
    'cs_pin: adxl345Mcu:PA4',
    'spi_bus: spi1',
    '',
    '[resonance_tester]',
    'accel_chip: adxl345',
    'probe_points: 0, 0, 20',
    '',
  );
  if (s.sleigh && SLEIGH_PRINTERS.includes(printer)) out.push(
    '# The page\'s Peripherals card: the Kiln OS plugin Sleigh the Demons, its',
    '# macros as ENABLE_PLUGIN includes them (py/stage.sh puts the file there)',
    '[include /data/ad5x/plugins/sleigh/plugin.cfg]',
    '',
  );
  if (!s.probe && PROBE_PRINTERS.includes(printer)) out.push(
    '# The page\'s Peripherals card: the level switch unplugged. Probing off, as',
    '# Kiln OS has it on a printer without one (local.cfg): probe moves and new',
    '# meshes are refused, PRINT_START prints on the saved default mesh',
    '[gcode_macro _KILN_PROBE]',
    'variable_enabled: False',
    '',
  );
  return out.join('\n');
}

/** What the worker needs for the accelerometer board (undefined: none) */
export function adxlSetup(s: PeripheralState, printer: string) {
  return s.adxl && ADXL_PRINTERS.includes(printer) ? {} : undefined;
}

/** What the worker needs for the card reader (undefined: none) */
export function readerSetup(s: PeripheralState) {
  return s.reader ? { path: readerPath(s), plugged: s.plugged, tag: tagImage(s.tag, s.written), bridge: s.bridge, weight: s.weight }
    : undefined;
}

/** What the worker needs for the VDS (undefined: none) */
export function vdsSetup(s: PeripheralState, printer: string) {
  return s.vds && VDS_PRINTERS.includes(printer)
    ? { path: vdsPath(s, printer), socket: printer === 'creator5pro', plugged: s.vdsPlugged, roomRh: s.vdsRoom, rate: s.vdsFast ? 60 : 1, faults: s.vdsFaults.slice() }
    : undefined;
}

/** What the worker needs for the hub (undefined: none) */
export function hubSetup(s: PeripheralState, printer: string) {
  return s.hub && HUB_PRINTERS.includes(printer) ? { path: HUB_PATH, plugged: s.hubPlugged, units: HUB_UNITS, spools: s.hubSpools.slice(),
                   powered: s.hubPowered.slice() } : undefined;
}

/** What the worker needs for the Bluetooth scale and the pad's kernel
 * (undefined: not a printer with Bluetooth here, or no LaneTag) */
export function bleSetup(s: PeripheralState, printer: string) {
  if (!BLE_PRINTERS.includes(printer) || !(s.reader || s.ble)) return undefined;
  return { adapter: s.kernel === 'mainline', kernel: KERNELS[s.kernel] ?? '', present: s.ble && s.blePresent,
           weight: s.weight };
}

/** What the worker needs for the AD5X's IFS (undefined: not its printer) */
export function ifsSetup(s: PeripheralState, printer: string) {
  return IFS_PRINTERS.includes(printer)
    ? { path: IFS_PATH, plugged: s.ifsPlugged, powered: s.ifsPowered, spools: s.ifsSpools, fault: s.ifsFault } : undefined;
}

/** The tag `id` as it was last written, else as a new one holds it (null: none) */
export function tagImage(id: string | null, written: Record<string, string> = {}): TagImage | null {
  const t = TAGS.find((x) => x.id === id);
  if (!t) return null;
  const uid = uidFor(t.id);
  const hex = written[t.id];
  return { uid, memory: hex ? Uint8Array.from(hex.match(/../g)!, (b) => parseInt(b, 16))
    : ntag215(uid, t.spool ? openspoolNdef(t.spool as never) : []) };
}

/** klippy wrote `tag`: it holds that from now on. Its id (null: not one of TAGS) */
export function keepTag(printer: string, s: PeripheralState, tag: TagImage): string | null {
  const t = TAGS.find((x) => uidFor(x.id).join() === Array.from(tag.uid).join());
  if (!t) return null;
  s.written[t.id] = Array.from(tag.memory, (b) => b.toString(16).padStart(2, '0')).join('');
  save(printer, s);
  return t.id;
}

export interface PeripheralsHooks {
  printer: string;                       // the printer's profile id
  canRestart(): boolean;                 // asks first while a print runs
  plug(on: boolean): void;               // live, when the printer runs
  setTag(tag: TagImage | null): void;    // live
  setWeight(grams: number): void;        // live: the bridge's scale, the Bluetooth scale
  setBlePresent(on: boolean): void;      // live: the Bluetooth scale on or off
  plugHub(on: boolean): void;            // live
  setHubSpool(lane: number, on: boolean): void; // live
  setHubUnit(unit: number, on: boolean): void;  // live
  plugVds(on: boolean): void;            // live
  setVdsFault(chamber: number, fault: string): void; // live
  setVdsRoom(rh: number): void;          // live
  setVdsRate(rate: number): void;        // live
  setHat(on: boolean): void;             // live: the U1's top cover
  setPlate(on: boolean): void;           // live: the U1's build plate
  setU1Lane(lane: number, state: string): void;   // live: a U1 lane's spool in, out, run out
  setU1Tag(lane: number, tag: U1Tag | null): void; // live: the tag on a U1 lane's spool
  u1Spools(colors: (number | null)[]): void;      // the model's spools
  u1Lanetag?: boolean;                   // the U1 on Kiln OS, with lanetag-klipper: its Filament Detection row
  plugIfs(on: boolean): void;            // live
  setIfsPower(on: boolean): void;        // live
  setIfsFault(fault: string): void;      // live
  setIfsSpool(lane: number, on: boolean): void; // live
  setPurgeBin?(on: boolean): void;       // live: the purge bin on the model
  adxlEmulated?: Promise<boolean>;       // the accelerometer board is emulated (its cable and firmware rows)
  plugAdxl?(on: boolean): void;          // live
  rollbackAdxl?(): void;                 // Kiln's own rollback to FLSun's firmware, from its backup
  renewAdxl?(): Promise<void>;           // the board as shipped, its flash and Kiln's backup forgotten
  viewOnly?: boolean;                    // no emulated printer to plug parts into: the model's rows only
}

export interface HubLaneView { lane: number; loaded: boolean; tip: number; present: boolean; state: number; chan: number }

export interface VdsChamberView { state: number; paused: boolean; temp: number; shown: number; rh: number; target: number;
  humidityMode: boolean; total: number; fault: string; remaining: number }
export interface VdsView { version: string; boot: boolean; chambers: VdsChamberView[]; log: string[] }

export interface IfsLaneView { lane: number; loaded: boolean; ranOut: boolean; tip: number; state: number; chan: number }

export interface AdxlState { present?: boolean; version?: string; state?: string }

export interface PeripheralsView {
  /** The hub's lanes as its IFS units report them (session.onHubLanes) */
  hubLanes(lanes: HubLaneView[], head: boolean): void;
  /** The AD5X's IFS: its channels, and filament at the head's sensor (session.onIfs) */
  ifs(lanes: IfsLaneView[], head: boolean): void;
  /** klippy wrote the tag on the reader (session.onTagWrite) */
  tagWritten(tag: TagImage): void;
  /** The VDS's chambers as the dryer sees them (session.onVds) */
  vds(v: VdsView): void;
  /** What Kiln's check of the accelerometer board found (/run/kiln/adxl.json) */
  adxl(state: AdxlState): void;
  /** Its flash's output on the touchscreen (null: over) */
  adxlLog(line: string | null): void;
  /** The top cover's fans (rpm: exhaust, inner) as the board turns them */
  hatFans(rpm: number[]): void;
  /** The U1's lanes: filament at each head's switch (session.onWorld) */
  u1Lanes(atSwitch: boolean[]): void;
}

/** Where the camera's picture goes: Kiln OS's /webcam/ (server/'s camera.py),
 * only this page (no server/, or a system that doesn't serve a camera here),
 * or nowhere, the printer being off */
export type CameraPlace = 'server' | 'page' | 'off';

/**
 * The Camera card, on every printer: a USB camera in the chamber, or the
 * U1's case camera. Its picture is the chamber from the 3D view. On Kiln OS
 * with server/ it is served as Kiln serves one (camera.py: ustreamer's
 * /webcam/, and in Moonraker's webcams) and the card shows that stream, what
 * HelixScreen gets; elsewhere the page draws it on the card. The switch in
 * the header turns the camera on or off, live, also while the card is
 * folded. Returns what shows another printer (the simulated engine changes
 * printers without a reload).
 */
export function cameraCard(card: Card, h: {
  setCamera(on: boolean): void;            // live, where it is served
  draw(canvas: HTMLCanvasElement): void;   // the picture now
  place: Promise<CameraPlace>;
}): (printer: string, state: PeripheralState) => void {
  let printer = '';
  let state: PeripheralState | null = null;
  let place: CameraPlace | null = null; // not known yet
  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'set-button cam-switch';
  toggle.setAttribute('role', 'switch');
  toggle.setAttribute('aria-label', 'Camera');
  const img = document.createElement('img');
  img.alt = 'The camera\'s stream, as Moonraker\'s clients get it';
  const canvas = document.createElement('canvas');
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', 'The camera\'s picture');
  const note = document.createElement('small');
  note.className = 'cam-note';
  const live = (p: CameraPlace) => !!state?.camera && place === p;
  const stream = whileShown(img, () => live('server'));
  // the page's own picture, 5 a second while the card is on screen
  let shown = false;
  let timer = 0;
  const frame = () => {
    clearTimeout(timer);
    if (!shown || !live('page')) return;
    if (!document.hidden) h.draw(canvas);
    timer = window.setTimeout(frame, 200);
  };
  new IntersectionObserver((es) => { shown = es[es.length - 1].isIntersecting; frame(); }).observe(canvas);
  const paint = () => {
    if (!state) return;
    const builtIn = HAT_PRINTERS.includes(printer);
    toggle.disabled = !place;
    toggle.textContent = state.camera ? 'On' : 'Off';
    toggle.title = builtIn ? 'Turn the case camera on or off' : 'Plug the USB camera in or out';
    toggle.classList.toggle('on', state.camera);
    toggle.setAttribute('aria-checked', String(state.camera));
    img.className = canvas.className = builtIn ? 'cam-view wide' : 'cam-view';
    img.hidden = !live('server');
    canvas.hidden = !live('page');
    const what = builtIn ? 'The camera built into the chamber' : 'A USB camera in the chamber';
    note.textContent = !state.camera ? 'The camera is off'
      : place === 'off' ? 'The printer is off'
      : place === 'page' ? `${what}, the picture the 3D view. On this page only: Moonraker doesn't have it here`
      : `${what}, "${builtIn ? 'case' : 'Chamber/Bed'}" in Moonraker's webcams. The picture is the 3D view`;
    card.setStatus(state.camera ? 'on' : 'off');
    stream();
    frame();
  };
  toggle.addEventListener('click', () => {
    if (!state) return;
    state.camera = !state.camera;
    save(printer, state);
    if (place === 'server') h.setCamera(state.camera);
    paint();
  });
  card.tools.appendChild(toggle);
  card.body.append(img, canvas, note);
  void h.place.then((p) => { place = p; paint(); });
  return (id, s) => { printer = id; state = s; paint(); };
}

/**
 * The Peripherals cards: `card` has the printer maker's own parts (official:
 * the U1's top cover and feeders, the AD5X's IFS, the VDS in the Creator 5's socket, the level
 * switch, the U1's Filament Detection), `third` LaneTag's devices and what
 * maps to them (card readers, the Bridge's and Bluetooth scales, the LaneTag
 * Hub) and parts on adapters (a VDS on USB to RS-485).
 * Without `third` all rows go to `card`
 */
export function peripheralsCard(card: Card, state: PeripheralState, h: PeripheralsHooks, third: Card | null = null): PeripheralsView {
  const api: PeripheralsView = { tagWritten: () => {}, hubLanes: () => {}, ifs: () => {}, vds: () => {}, adxl: () => {}, adxlLog: () => {}, hatFans: () => {}, u1Lanes: () => {} };
  let adxlSeen: AdxlState | null = null;
  api.adxl = (s) => { adxlSeen = s; };
  const body = card.body;
  body.classList.add('periph');
  third?.body.classList.add('periph');
  // the card the next rows go to
  let into = body;
  const official = () => { into = body; };
  const thirdParty = () => { into = third?.body ?? body; };
  const status = () => {
    const parts: string[] = [];
    const theirs: string[] = third ? [] : parts;
    if (state.reader) {
      if (state.bridge && state.weight) theirs.push(`${state.weight} g`);
      theirs.push(!state.plugged ? 'reader unplugged'
        : state.tag ? `tag: ${TAGS.find((t) => t.id === state.tag)?.label.split(' (')[0] ?? state.tag}` : 'reader, no tag');
    }
    if (HAT_PRINTERS.includes(h.printer)) {
      const n = state.u1Lanes.filter((l) => l !== 'out').length;
      parts.push(`${n} spool${n === 1 ? '' : 's'}`, state.hat ? 'top cover' : 'no top cover');
      if (!state.plate) parts.push('plate off');
      if (h.u1Lanetag && state.u1Detect === 'lanetag') parts.push('LaneTag');
    }
    if (state.vds && VDS_PRINTERS.includes(h.printer))
      (VDS_OFFICIAL.includes(h.printer) ? parts : theirs).push(state.vdsPlugged ? 'VDS' : 'VDS unplugged');
    if (state.hub && HUB_PRINTERS.includes(h.printer)) theirs.push(state.hubPlugged ? 'hub' : 'hub unplugged');
    if (IFS_PRINTERS.includes(h.printer)) {
      const n = [0, 1, 2, 3].filter((c) => state.ifsSpools & (1 << c)).length;
      parts.push(!state.ifsPlugged ? 'IFS unplugged' : !state.ifsPowered ? 'IFS off' : `IFS, ${n} spool${n === 1 ? '' : 's'}${state.ifsFault ? ', fault' : ''}`);
    }
    if (!state.probe && PROBE_PRINTERS.includes(h.printer)) parts.push('no level switch');
    if (state.adxl && ADXL_PRINTERS.includes(h.printer)) parts.push(state.adxlPlugged ? 'ADXL345' : 'ADXL345 unplugged');
    if (state.purgeBin && PURGE_PRINTERS.includes(h.printer)) theirs.push('purge bin');
    if (BLE_PRINTERS.includes(h.printer)) {
      if (state.kernel === 'flsun') parts.push('FLSun 4.9 kernel');
      if (state.ble) theirs.push(state.blePresent ? `BT scale${state.bridge && state.reader ? '' : `, ${state.weight} g`}` : 'BT scale off');
    }
    card.setStatus(parts.join(', ') || 'none');
    third?.setStatus(theirs.join(', ') || 'none');
  };
  const row = (label: string, control: HTMLElement, note = '') => {
    const r = document.createElement('div');
    r.className = 'set-row';
    const l = document.createElement('span');
    l.className = 'set-label';
    l.textContent = label;
    r.append(l, control);
    if (note) {
      const n = document.createElement('small');
      n.textContent = note;
      r.appendChild(n);
    }
    into.appendChild(r);
    return r;
  };
  const seg = (options: [string, string][], value: () => string, pick: (v: string) => void, label: string) => {
    const s = document.createElement('span');
    s.className = 'card-seg';
    s.setAttribute('role', 'radiogroup');
    s.setAttribute('aria-label', label);
    const mark = () => s.querySelectorAll('button').forEach((b) => {
      const on = b.dataset.v === value();
      b.classList.toggle('on', on);
      b.setAttribute('aria-checked', String(on));
    });
    for (const [v, text] of options) {
      const b = document.createElement('button');
      b.type = 'button';
      b.dataset.v = v;
      b.textContent = text;
      b.setAttribute('role', 'radio');
      b.addEventListener('click', () => { pick(v); mark(); });
      s.appendChild(b);
    }
    mark();
    return s;
  };

  // the U1's feeders and top cover: its only rows (its maker's klippy has no Kiln plugins)
  if (HAT_PRINTERS.includes(h.printer)) {
    // Filament Detection picks who reads the U1's own RFID reader: official
    if (h.u1Lanetag) detectRow();
    feederRows();
    plateRow();
    hatRows();
    vdsRows();
    status();
    return api;
  }

  // the owner's purge bin and wiper (the model only): third party
  if (PURGE_PRINTERS.includes(h.printer)) {
    thirdParty();
    row('Purge bin', seg([['off', 'None'], ['on', 'Bin + wiper pad']], () => (state.purgeBin ? 'on' : 'off'), (v) => {
      if ((v === 'on') === state.purgeBin) return;
      state.purgeBin = v === 'on';
      save(h.printer, state);
      h.setPurgeBin?.(state.purgeBin);
      status();
    }, 'Purge bin'),
      'An owner\'s add-on, not stock: a printed purge bin with a silicone wiper pad, hung under the docks by the purge spot '
      + '(X 274, Y 255). On the model only: nothing collides with it, and no config names it. Put on or taken off live');
    official();
  }
  if (h.viewOnly) { status(); return api; }

  // the level switch: part of the printer, so first
  if (PROBE_PRINTERS.includes(h.printer)) {
    row('Level switch', seg([['in', 'Plugged in'], ['out', 'Unplugged']],
      () => (state.probe ? 'in' : 'out'), (v) => {
        if ((v === 'in') === state.probe || !h.canRestart()) return;
        state.probe = v === 'in';
        save(h.printer, state);
        location.reload();
      }, 'Level switch'),
      'The Z probe. Unplugged, Kiln OS turns probing off (_KILN_PROBE enabled: False, as in local.cfg): '
      + 'probe moves and new meshes are refused, PRINT_START prints on the saved default mesh. Changing it restarts the printer');
  }

  adxlRow();
  bleRows();
  official();

  thirdParty();
  const kind = () => (!state.reader ? 'off' : state.bridge ? 'bridge' : 'pn532');
  row('Card reader', seg([['off', 'None'], ['pn532', 'PN532 (USB)'], ['bridge', 'LaneTag Bridge']],
    kind, (v) => {
      if (v === kind() || !h.canRestart()) return;
      state.reader = v !== 'off';
      state.bridge = v === 'bridge';
      save(h.printer, state);
      location.reload();
    }, 'Card reader'),
    'An NFC reader for spool tags, read by LaneTag for Klipper (lanetag_klipper): a PN532 on a USB-serial adapter, or a LaneTag Bridge (a PN532 and a scale on USB). Changing it restarts the printer');

  official();
  if (IFS_PRINTERS.includes(h.printer)) ifsRows();
  hubRows();
  official();
  vdsRows();
  if (!state.reader) { status(); return api; }
  thirdParty();

  row('Plugged in', seg([['in', 'In'], ['out', 'Out']], () => (state.plugged ? 'in' : 'out'), (v) => {
    state.plugged = v === 'in';
    save(h.printer, state);
    h.plug(state.plugged);
    status();
  }, 'Card reader plugged in'), state.bridge
    ? `Its USB port, ${readerPath(state)}: pulling it is what the plugin sees when the cable comes out`
    : `Its USB-serial port, ${READER_PATH}: pulling it is what the plugin sees when the cable comes out`);

  const pick = document.createElement('select');
  pick.className = 'periph-tag';
  pick.setAttribute('aria-label', 'Tag');
  for (const t of TAGS) pick.add(new Option(t.label, t.id));
  pick.value = state.tag ?? TAGS[0].id;
  const lay = document.createElement('button');
  lay.type = 'button';
  lay.className = 'set-button';
  const mark = () => {
    lay.textContent = state.tag ? 'Take it off' : 'Lay it on the reader';
    lay.classList.toggle('on', !!state.tag);
    pick.disabled = !!state.tag;
    fresh.hidden = !state.written[state.tag ?? pick.value];
  };
  // a tag klippy wrote keeps it; this makes it the new one again
  const fresh = document.createElement('button');
  fresh.type = 'button';
  fresh.className = 'set-button';
  fresh.textContent = 'As new';
  fresh.title = 'What was written on this tag is gone: it holds what a new one does';
  fresh.addEventListener('click', () => {
    delete state.written[state.tag ?? pick.value];
    save(h.printer, state);
    if (state.tag) h.setTag(tagImage(state.tag));
    mark();
  });
  pick.addEventListener('change', () => mark());
  api.tagWritten = (tag) => { if (keepTag(h.printer, state, tag)) mark(); };
  lay.addEventListener('click', () => {
    state.tag = state.tag ? null : pick.value;
    save(h.printer, state);
    h.setTag(tagImage(state.tag, state.written));
    mark();
    status();
  });
  const tagBox = document.createElement('span');
  tagBox.className = 'periph-tagbox';
  tagBox.append(pick, lay, fresh);
  row('Tag', tagBox, 'A spool\'s NFC tag (NTAG215). Laid on, the plugin reads it and asks which slot it goes to. What the printer writes on it stays on it');
  mark();
  if (state.bridge) scaleRow();
  status();
  return api;

  // The accelerometer board (the V400's: an ADXL345 on USB)
  function adxlRow() {
    if (!ADXL_PRINTERS.includes(h.printer)) return;
    row('Accelerometer', seg([['off', 'None'], ['adxl', 'ADXL345 (USB board)']],
      () => (state.adxl ? 'adxl' : 'off'), (v) => {
        if ((v === 'adxl') === state.adxl || !h.canRestart()) return;
        state.adxl = v === 'adxl';
        save(h.printer, state);
        location.reload();
      }, 'Accelerometer'),
      'FLSun\'s accelerometer: an ADXL345 on a USB board of its own (an STM32F103 running Klipper) that clips '
      + 'to the effector. With it set up, Klipper has [adxl345] and [resonance_tester]: '
      + 'ACCELEROMETER_QUERY, TEST_RESONANCES, SHAPER_CALIBRATE. It feels the effector\'s moves. Changing it restarts the printer');
    const here = into;
    if (state.adxl) void h.adxlEmulated?.then((on) => { if (on) adxlBoardRows(here); });
  }

  // ... emulated: its cable, and the firmware on it (as Kiln OS found it)
  function adxlBoardRows(where: HTMLElement) {
    const was = into;
    const after = [...where.children].find((c) => c.textContent?.startsWith('Accelerometer'));
    into = where;
    const from = where.children.length;
    row('Its USB cable', seg([['in', 'In'], ['out', 'Out']], () => (state.adxlPlugged ? 'in' : 'out'), (v) => {
      state.adxlPlugged = v === 'in';
      save(h.printer, state);
      h.plugAdxl?.(state.adxlPlugged);
      status();
    }, 'Accelerometer cable'), 'The board\'s cable to the pad. Kiln OS looks for the board when the printer starts; plugged in later, '
      + 'the KILN_ADXL macro\'s Check sets it up');
    const box = document.createElement('span');
    box.className = 'periph-tagbox';
    const what = document.createElement('span');
    const button = (label: string, title: string, run: () => void) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'set-button';
      b.textContent = label;
      b.title = title;
      b.addEventListener('click', run);
      return b;
    };
    const back = button('Roll back', 'Kiln\'s own rollback (kiln-flsun-adxl rollback, over SSH on the printer): FLSun\'s firmware '
      + 'from the backup it took, over USB. Klipper restarts', () => { if (h.canRestart()) h.rollbackAdxl?.(); });
    const renew = button('As shipped', 'Another board, with FLSun\'s firmware as shipped; the printer forgets this one\'s backup. '
      + 'Restarts the printer', () => { if (h.canRestart()) void h.renewAdxl?.().then(() => location.reload()); });
    let found: AdxlState | null = null;
    let line: string | null = null;
    const paint = () => {
      what.textContent = line !== null ? line
        : !found ? 'not checked yet'
          : !found.present ? 'no board found'
            : `${found.state === 'stock' ? 'FLSun\'s' : found.state === 'current' ? 'Kiln OS\'s' : found.state === 'old' ? 'Kiln OS\'s, older' : 'unknown'}`;
      what.title = found?.version ?? '';
      back.disabled = line !== null || !found?.present || found.state === 'stock' || found.state === 'unknown';
      renew.disabled = line !== null;
    };
    box.append(what, back, renew);
    row('Its firmware', box, 'What the board runs. It comes with FLSun\'s (Klipper v0.10), which Kiln OS\'s Klipper can\'t use: '
      + 'Kiln OS asks at start, and flashes its own over USB (KILN_ADXL). The board keeps it across reloads');
    api.adxl = (s) => { found = s; paint(); };
    api.adxlLog = (l) => { line = l; paint(); };
    if (adxlSeen) found = adxlSeen;
    paint();
    // next to the board's row
    const rows = [...where.children].slice(from);
    if (after) after.after(...rows);
    into = was;
  }

  // The AD5X's IFS: its cable (its port answers, or not), its power, its
  // spools, what is wrong with it
  function ifsRows() {
    row('IFS cable', seg([['in', 'In'], ['out', 'Out']], () => (state.ifsPlugged ? 'in' : 'out'), (v) => {
      state.ifsPlugged = v === 'in';
      save(h.printer, state);
      h.plugIfs(state.ifsPlugged);
      status();
    }, 'IFS cable'), `The Flashforge IFS on its own firmware, run by Kiln OS's ifs.py over ${IFS_PATH} (the printer's ttyS4). `
      + 'Out: nobody answers there');
    const box = document.createElement('span');
    box.className = 'periph-ifs';
    let live: IfsLaneView[] | null = null;
    let head = false;
    const power = document.createElement('button');
    power.type = 'button';
    power.className = 'set-button';
    const lanes = [0, 1, 2, 3].map((c) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'periph-lane';
      b.textContent = String(c + 1);
      b.addEventListener('click', () => {
        const on = !(state.ifsSpools & (1 << c));
        state.ifsSpools ^= 1 << c;
        save(h.printer, state);
        h.setIfsSpool(c + 1, on);
        if (live?.[c]) live[c] = { ...live[c], loaded: on };
        paint();
        status();
      });
      return b;
    });
    const headMark = document.createElement('small');
    headMark.className = 'periph-head';
    const paint = () => {
      power.textContent = `IFS: ${state.ifsPowered ? 'On' : 'Off'}`;
      power.classList.toggle('on', state.ifsPowered);
      power.setAttribute('aria-pressed', String(state.ifsPowered));
      lanes.forEach((b, c) => {
        const l = live?.[c];
        const loaded = !!(state.ifsSpools & (1 << c));
        b.classList.toggle('on', loaded);
        b.classList.toggle('moving', !!l && l.state !== IFS_READY && l.chan === c + 1);
        b.classList.toggle('off', !state.ifsPowered);
        b.setAttribute('aria-pressed', String(loaded));
        b.classList.toggle('ran-out', !loaded && !!l?.ranOut);
        b.title = `Channel ${c + 1}: ` + (loaded ? `spool in${l?.tip ? `, strand ${l.tip} mm out` : ''}: click and it runs out`
          : `${l?.ranOut ? 'ran out, the end of its strand still in the tube' : 'empty'}: click to put a spool in`);
      });
      headMark.textContent = head ? 'filament at the head\'s sensor' : 'head\'s sensor empty';
      headMark.classList.toggle('on', head);
    };
    power.addEventListener('click', () => {
      state.ifsPowered = !state.ifsPowered;
      save(h.printer, state);
      h.setIfsPower(state.ifsPowered);
      paint();
      status();
    });
    const fault = document.createElement('select');
    fault.setAttribute('aria-label', 'IFS fault');
    for (const [v, l] of IFS_FAULTS) fault.add(new Option(l, v));
    fault.value = state.ifsFault;
    fault.addEventListener('change', () => {
      state.ifsFault = fault.value;
      save(h.printer, state);
      h.setIfsFault(state.ifsFault);
      status();
    });
    box.append(power, ...lanes, fault, headMark);
    row('Spools', box, 'Click a channel to put a spool in, or to have it run out: the IFS sees that at once, the head\'s filament sensor when the strand\'s end has passed it. '
      + 'A channel that jams stalls at its next move; an IFS that can\'t home gets stuck at the next channel change');
    api.ifs = (l, hd) => {
      live = l;
      head = hd;
      // an eject takes a spool out: the next start has it out too
      const spools = l.reduce((m, x, c) => (x.loaded ? m | (1 << c) : m), 0);
      if (spools !== state.ifsSpools) {
        state.ifsSpools = spools;
        save(h.printer, state);
        status();
      }
      paint();
    };
    paint();
  }

  // The V400 pad's kernel and a Bluetooth scale near the printer: before
  // the reader's rows (which stop here without a reader)
  function bleRows() {
    if (!BLE_PRINTERS.includes(h.printer)) return;
    row('Pad kernel', seg([['mainline', 'Mainline (Bluetooth)'], ['flsun', 'FLSun 4.9 (no Bluetooth)']],
      () => state.kernel, (v) => {
        if (v === state.kernel || !h.canRestart()) return;
        state.kernel = v;
        save(h.printer, state);
        location.reload();
      }, 'Pad kernel'),
      'The Speeder Pad has Bluetooth under the mainline kernel only; FLSun\'s 4.9 kernel is built without it '
      + '(LaneTag for Klipper\'s NFC_STATUS then says so). Changing it restarts the printer');
    thirdParty();
    row('Bluetooth scale', seg([['off', 'None'], ['renpho', 'Renpho ES-SNG01']],
      () => (state.ble ? 'renpho' : 'off'), (v) => {
        if ((v === 'renpho') === state.ble || !h.canRestart()) return;
        state.ble = v === 'renpho';
        save(h.printer, state);
        location.reload();
      }, 'Bluetooth scale'),
      'A kitchen scale LaneTag for Klipper reads with the pad\'s own Bluetooth (no LaneTag Bridge): a scanned '
      + 'spool\'s settled weight goes to its spool. Changing it restarts the printer');
    if (!state.ble) return;
    row('Scale power', seg([['on', 'On'], ['off', 'Off']], () => (state.blePresent ? 'on' : 'off'), (v) => {
      state.blePresent = v === 'on';
      save(h.printer, state);
      h.setBlePresent(state.blePresent);
      status();
    }, 'Bluetooth scale power'), 'Off, it isn\'t heard: LaneTag for Klipper searches until it is on again');
    // one pan: the bridge's scale row shows it when there is a bridge
    if (!(state.reader && state.bridge)) scaleRow();
  }

  // The bridge's scale: what is on its pan (an HX711 load cell, calibrated)
  function scaleRow() {
    const box = document.createElement('span');
    box.className = 'periph-tagbox';
    const range = document.createElement('input');
    range.type = 'range';
    range.min = '0';
    range.max = '1500';
    range.step = '5';
    range.value = String(state.weight);
    range.className = 'periph-weight';
    range.setAttribute('aria-label', 'Weight on the scale (g)');
    const shown = document.createElement('span');
    shown.className = 'periph-grams';
    const set = (g: number) => {
      state.weight = g;
      range.value = String(g);
      shown.textContent = g ? `${g} g` : 'empty';
      save(h.printer, state);
      h.setWeight(g);
      status();
    };
    range.addEventListener('input', () => set(Number(range.value)));
    const preset = (label: string, g: number) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'set-button';
      b.textContent = label;
      b.addEventListener('click', () => set(g));
      return b;
    };
    box.append(range, shown, preset('Empty', 0), preset('Full spool', 1245), preset('Half', 745));
    shown.textContent = state.weight ? `${state.weight} g` : 'empty';
    row('Scale', box, 'The weight on the bridge\'s scale (a 1 kg spool with its 245 g reel when full). Set a spool down after a scan: the plugin saves what is left once it knows the empty reel\'s weight');
  }

  // The U1's four lanes (T0-T3): the spool in each, put in at the feeder's
  // port, loaded to the head or taken out, run out mid-print; and the tag on
  // it, which the RFID coil by the spool holder reads (FILAMENT_DT_QUERY)
  // Who reads the U1's spool tags on Kiln OS
  function detectRow() {
    row('Filament Detection', seg([['snapmaker', 'Snapmaker'], ['lanetag', 'LaneTag for Klipper']],
      () => state.u1Detect, (v) => {
        if (v === state.u1Detect || !h.canRestart()) return;
        state.u1Detect = v;
        save(h.printer, state);
        location.reload();
      }, 'Filament Detection'),
      "Who reads the spools' tags: the printer's own reader (Snapmaker's signed tags), or the plugin LaneTag for "
      + 'Klipper (Snapmaker\'s and OpenSpool tags) with that reader off. Changing it restarts the printer');
  }

  function feederRows() {
    const sw: HTMLElement[] = [];
    const sendTag = (i: number) => h.setU1Tag(i, u1TagImage(state, i));
    const changed = (i: number) => { save(h.printer, state); sendTag(i); h.u1Spools(u1SpoolColors(state)); status(); };
    for (let i = 0; i < 4; i++) {
      const box = document.createElement('span');
      box.className = 'periph-tagbox';
      const spool = seg([['loaded', 'Loaded'], ['in', 'At port'], ['out', 'None']], () => state.u1Lanes[i], (v) => {
        if (v === state.u1Lanes[i]) return;
        state.u1Lanes[i] = v;
        h.setU1Lane(i, v);
        changed(i);
      }, `Lane ${i + 1} spool`);
      const pick = document.createElement('select');
      pick.setAttribute('aria-label', `Lane ${i + 1} tag`);
      for (const [v, text] of [['', 'No tag'], ...U1_TAGS.map((t) => [t.id, t.label])]) {
        const o = document.createElement('option');
        o.value = v;
        o.textContent = text;
        pick.appendChild(o);
      }
      pick.value = state.u1Tags[i] ?? '';
      const file = document.createElement('input');
      file.type = 'file';
      file.accept = '.bin,.dump,.mfd';
      file.style.display = 'none';
      file.addEventListener('change', async () => {
        const f = file.files?.[0];
        if (!f) return;
        const b = new Uint8Array(await f.arrayBuffer());
        if (b.length !== 1024 && b.length !== 540) { alert('A tag dump is 1024 bytes (MIFARE Classic 1K) or 540 (NTAG215)'); return; }
        state.u1Dumps[i] = btoa(String.fromCharCode(...b));
        state.u1Tags[i] = 'dump';
        changed(i);
      });
      pick.addEventListener('change', () => {
        if (pick.value === 'dump') { file.click(); if (!state.u1Dumps[i]) return; }
        state.u1Tags[i] = pick.value || null;
        changed(i);
      });
      const runOut = document.createElement('button');
      runOut.type = 'button';
      runOut.textContent = 'Run out';
      runOut.title = 'The spool runs out: its tail goes through the feeder and on to the nozzle';
      runOut.addEventListener('click', () => {
        if (state.u1Lanes[i] === 'out') return;
        h.setU1Lane(i, 'end');
        state.u1Lanes[i] = 'out';
        changed(i);
        spool.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.v === 'out'));
      });
      const at = document.createElement('small');
      sw.push(at);
      box.append(spool, pick, file, runOut, at);
      row(`Lane ${i + 1} (T${i})`, box, i ? '' : 'Each lane\'s spool and the tag on it. Loaded: through the feeder to the head; At port: put in at the feeder, '
        + 'for the feeder to take (it loads on its own); None: taken out. Run out ends the spool mid-print. The RFID reader (two FM175xx '
        + 'chips, a coil per spool) reads the tag: only MIFARE Classic tags signed by Snapmaker. An unsigned or OpenSpool tag shows as no spool, as on the printer');
    }
    api.u1Lanes = (lanes) => lanes.forEach((on, i) => { if (sw[i]) sw[i].textContent = on ? 'at the head' : 'clear of the head'; });
  }

  // The U1's build plate: on the bed, or taken off for the XYZ offset calibration
  function plateRow() {
    row('Build plate', seg([['on', 'On the bed'], ['off', 'Taken off']], () => (state.plate ? 'on' : 'off'), (v) => {
      if ((v === 'on') === state.plate) return;
      state.plate = v === 'on';
      save(h.printer, state);
      h.setPlate(state.plate);
      status();
    }, 'Build plate'),
    'The PEI sheet on the heated bed. The coil probe senses the nearest metal: with the plate off it reads the bare bed '
      + '1 mm lower, and the calibration hole near the back left corner (13, 234.5) that Snapmaker\'s XYZ offset calibration '
      + 'probes (XYZ_OFFSET_CALIBRATE: its floor, then its wall in +-Y). Taken off or put back live; '
      + 'the plate\'s thickness and the hole\'s size are guesses');
  }

  // The U1's top cover: on or off, and its two fans as the board runs them
  function hatRows() {
    let fansRow: HTMLElement | null = null;
    const fanText = document.createElement('small');
    const paintFans = () => { if (fansRow) fansRow.style.display = state.hat ? '' : 'none'; };
    row('Top cover', seg([['off', 'None'], ['on', 'Top cover']], () => (state.hat ? 'on' : 'off'), (v) => {
      if ((v === 'on') === state.hat) return;
      state.hat = v === 'on';
      save(h.printer, state);
      h.setHat(state.hat);
      paintFans();
      status();
    }, 'Top cover'),
    'The clear hood over the rim, with its airflow: a recirculation fan through a three-stage filter '
      + '(G3 pre-filter, coconut-shell activated carbon, H12 HEPA) and an exhaust fan out of the back. '
      + 'The main board senses it (PA7); Snapmaker\'s [purifier] runs both fans (SET_PURIFIER, M106 P3). '
      + 'Put on or taken off live');
    const box = document.createElement('span');
    box.className = 'periph-tagbox';
    fanText.textContent = 'Exhaust off, filter fan off';
    box.appendChild(fanText);
    fansRow = row('Cover fans', box, 'As the emulated main board turns them (TIM1 PWM, PE15 power); the filter fan\'s tachometer on PA6');
    paintFans();
    api.hatFans = (rpm) => {
      const f = (r: number) => (r > 0 ? `${Math.round(r)} rpm` : 'off');
      fanText.textContent = `Exhaust ${f(rpm[0])}, filter fan ${f(rpm[1])}`;
    };
  }

  // The Flashforge VDS dryer's rows: before the reader's (which stop without one)
  function vdsRows() {
    if (!VDS_PRINTERS.includes(h.printer)) return;
    if (!VDS_OFFICIAL.includes(h.printer)) thirdParty();
    const socket = h.printer === 'creator5pro';
    row('VDS dryer', seg([['off', 'None'], ['vds', socket ? 'VDS (socket)' : 'VDS (USB RS-485)']],
      () => (state.vds ? 'vds' : 'off'), (v) => {
        if ((v === 'vds') === state.vds || !h.canRestart()) return;
        state.vds = v === 'vds';
        save(h.printer, state);
        location.reload();
      }, 'VDS dryer'),
      (socket ? 'A Flashforge VDS filament dryer in the printer\'s VDS socket (/dev/ttyS3)'
        : 'A Flashforge VDS filament dryer on a USB to RS-485 adapter')
      + ', run by ff-vds (VDS_DRY, VDS_STATUS, VDS_FLASH...). Adding or removing it restarts the printer');
    if (!state.vds) return;
    row('VDS plugged in', seg([['in', 'In'], ['out', 'Out']], () => (state.vdsPlugged ? 'in' : 'out'), (v) => {
      state.vdsPlugged = v === 'in';
      save(h.printer, state);
      h.plugVds(state.vdsPlugged);
      status();
    }, 'VDS plugged in'), socket ? 'Its cable in the socket, /dev/ttyS3: out, the VDS stops answering'
      : `The adapter's USB port, ${vdsPath(state, h.printer)}: out, the port is gone as when the cable comes out`);
    const boxes = document.createElement('span');
    boxes.className = 'periph-vds';
    const info = document.createElement('small');
    const shown: HTMLElement[] = [];
    for (let i = 0; i < 2; i++) {
      const box = document.createElement('span');
      box.className = 'periph-vds-ch';
      const head = document.createElement('b');
      head.textContent = `Chamber ${'AB'[i]}`;
      const text = document.createElement('span');
      const fault = document.createElement('select');
      fault.setAttribute('aria-label', `Chamber ${'AB'[i]} fault`);
      for (const [v, l] of VDS_FAULTS) fault.add(new Option(v ? `Fault: ${l}` : 'No fault', v));
      fault.value = state.vdsFaults[i];
      fault.addEventListener('change', () => {
        state.vdsFaults[i] = fault.value;
        save(h.printer, state);
        h.setVdsFault(i, fault.value);
      });
      box.append(head, text, fault);
      shown.push(text);
      boxes.appendChild(box);
    }
    boxes.appendChild(info);
    row('Chambers', boxes, 'What the dryer\'s sensors read (the VDS shows the target while within 2 °C of it). A fault breaks that part: the thermistor and the fan end a run');
    const room = document.createElement('input');
    room.type = 'range'; room.min = '10'; room.max = '90'; room.step = '1';
    room.value = String(state.vdsRoom);
    room.className = 'periph-weight';
    room.setAttribute('aria-label', 'Room humidity (%)');
    const roomShown = document.createElement('span');
    roomShown.className = 'periph-grams';
    roomShown.textContent = `${state.vdsRoom} %`;
    room.addEventListener('input', () => {
      state.vdsRoom = Number(room.value);
      roomShown.textContent = `${state.vdsRoom} %`;
      save(h.printer, state);
      h.setVdsRoom(state.vdsRoom);
    });
    const roomBox = document.createElement('span');
    roomBox.className = 'periph-tagbox';
    roomBox.append(room, roomShown);
    row('Room humidity', roomBox, 'Idle chambers creep back to it; humidity mode starts a chamber above its limit (M21 A / B)');
    row('VDS clock', seg([['1', 'Real time'], ['60', '60x']], () => (state.vdsFast ? '60' : '1'), (v) => {
      state.vdsFast = v === '60';
      save(h.printer, state);
      h.setVdsRate(state.vdsFast ? 60 : 1);
    }, 'VDS clock'), 'At 60x an 8 h drying run takes 8 minutes of printer time');
    const state_ = (c: VdsChamberView) => c.fault === 'thermistor' || c.fault === 'fan' ? 'stopped (fault)'
      : c.state === 2 ? (c.paused ? 'paused' : `drying to ${c.target} °C, ${Math.floor(c.remaining / 60)}:${String(c.remaining % 60).padStart(2, '0')} left`)
      : c.state === 1 ? `humidity mode, drying to ${c.target} °C` : 'idle';
    api.vds = (v) => {
      v.chambers.forEach((c, i) => {
        shown[i].textContent = `${c.temp.toFixed(1)} °C (shows ${c.shown}), ${c.rh} % RH, ${state_(c)}`
          + `${c.humidityMode ? ', humidity mode on' : ''}; dried ${c.total} min in all`;
      });
      info.textContent = v.boot ? `In its bootloader (M14 says Boot): waiting for a firmware update` : `Firmware ${v.version}`;
    };
  }

  // The LaneTag Hub's rows: before the reader's (which stop without one)
  function hubRows() {
    if (!HUB_PRINTERS.includes(h.printer)) return;
    thirdParty(); // the hub and its IFS units
    hubRow();
    if (state.hub) lanesRows();
  }
  function hubRow() {
    row('LaneTag Hub', seg([['off', 'None'], ['hub', `Hub + ${HUB_UNITS} IFS`]],
      () => (state.hub ? 'hub' : 'off'), (v) => {
        if ((v === 'hub') === state.hub || !h.canRestart()) return;
        state.hub = v === 'hub';
        save(h.printer, state);
        location.reload();
      }, 'LaneTag Hub'),
      `${HUB_UNITS} Flashforge IFS units as one ${HUB_UNITS * 4}-lane IFS on USB, run by AFC (AFC_IFS) and ifs.py. Adding or removing it restarts the printer`);
  }
  function lanesRows() {
    row('Hub plugged in', seg([['in', 'In'], ['out', 'Out']], () => (state.hubPlugged ? 'in' : 'out'), (v) => {
      state.hubPlugged = v === 'in';
      save(h.printer, state);
      h.plugHub(state.hubPlugged);
      status();
    }, 'LaneTag Hub plugged in'), `Its USB port, ${HUB_PATH}`);
    const units = document.createElement('span');
    units.className = 'periph-hub';
    const lanes: HTMLButtonElement[] = [];
    let live: HubLaneView[] | null = null;
    let head = false;
    const headMark = document.createElement('small');
    headMark.className = 'periph-head';
    const paint = () => {
      lanes.forEach((b, i) => {
        const u = Math.floor(i / 4), bit = 1 << (i % 4);
        const l = live?.[i];
        const loaded = l ? l.loaded : !!(state.hubSpools[u] & bit);
        const tip = l?.tip ?? 0;
        const moving = !!l && l.state !== 5 && l.chan === i % 4 + 1;
        b.classList.toggle('on', loaded);
        b.classList.toggle('moving', moving);
        b.classList.toggle('off', !state.hubPowered[u]);
        b.setAttribute('aria-pressed', String(loaded));
        b.textContent = String(i + 1);
        b.title = `Lane ${i + 1} (IFS ${u + 1} channel ${i % 4 + 1}): `
          + (!loaded ? 'empty: click to put a spool in'
            : `spool in${tip ? `, strand ${tip} mm out` : ''}: click to take it out`);
      });
      headMark.textContent = head ? 'filament at the toolhead sensor' : 'toolhead sensor empty';
      headMark.classList.toggle('on', head);
    };
    for (let u = 0; u < HUB_UNITS; u++) {
      const box = document.createElement('span');
      box.className = 'periph-ifs';
      const power = document.createElement('button');
      power.type = 'button';
      power.className = 'set-button';
      const markPower = () => {
        power.textContent = `IFS ${u + 1}: ${state.hubPowered[u] ? 'On' : 'Off'}`;
        power.classList.toggle('on', state.hubPowered[u]);
        power.setAttribute('aria-pressed', String(state.hubPowered[u]));
      };
      power.addEventListener('click', () => {
        state.hubPowered[u] = !state.hubPowered[u];
        save(h.printer, state);
        h.setHubUnit(u + 1, state.hubPowered[u]);
        markPower();
        paint();
      });
      markPower();
      box.appendChild(power);
      for (let c = 0; c < 4; c++) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'periph-lane';
        const i = u * 4 + c;
        b.addEventListener('click', () => {
          const on = !(state.hubSpools[u] & (1 << c));
          state.hubSpools[u] = on ? state.hubSpools[u] | (1 << c) : state.hubSpools[u] & ~(1 << c);
          save(h.printer, state);
          h.setHubSpool(i + 1, on);
          if (live?.[i]) live[i] = { ...live[i], loaded: on, tip: on ? live[i].tip : 0 };
          paint();
        });
        lanes.push(b);
        box.appendChild(b);
      }
      units.appendChild(box);
    }
    units.appendChild(headMark);
    row('Lanes', units,
      'Click a lane to put a spool in or take it out (the IFS sees it at once). A load feeds the strand to the T1\'s runout switch');
    api.hubLanes = (l, hd) => {
      live = l; head = hd;
      // an eject takes a spool out: the next start has it out too
      const spools = state.hubSpools.map((_, u) =>
        l.slice(u * 4, u * 4 + 4).reduce((m, x, c) => (x.loaded ? m | (1 << c) : m), 0));
      if (l.length >= HUB_UNITS * 4 && spools.slice(0, HUB_UNITS).some((v, u) => v !== state.hubSpools[u])) {
        state.hubSpools = spools;
        save(h.printer, state);
      }
      paint();
    };
    paint();
  }
}

/**
 * The Add-ons card: Kiln OS plugins installed on the printer (the plugin
 * catalog's add-ons), kept with the Peripherals card's state. Each one
 * changes klippy's config: picking one restarts the printer
 */
export function addonsCard(card: Card, state: PeripheralState,
                           h: Pick<PeripheralsHooks, 'printer' | 'canRestart'>): void {
  const body = card.body;
  body.classList.add('periph');
  card.setStatus(state.sleigh ? 'Sleigh the Demons' : 'none');
  const r = document.createElement('div');
  r.className = 'set-row';
  const l = document.createElement('span');
  l.className = 'set-label';
  l.textContent = 'Sleigh the Demons';
  const seg = document.createElement('span');
  seg.className = 'card-seg';
  seg.setAttribute('role', 'radiogroup');
  seg.setAttribute('aria-label', 'Sleigh the Demons');
  for (const [v, text] of [['off', 'Not installed'], ['on', 'Installed']]) {
    const b = document.createElement('button');
    b.type = 'button';
    b.dataset.v = v;
    b.textContent = text;
    b.setAttribute('role', 'radio');
    const on = (v === 'on') === state.sleigh;
    b.classList.toggle('on', on);
    b.setAttribute('aria-checked', String(on));
    b.addEventListener('click', () => {
      if ((v === 'on') === state.sleigh || !h.canRestart()) return;
      state.sleigh = v === 'on';
      save(h.printer, state);
      location.reload();
    });
    seg.appendChild(b);
  }
  const n = document.createElement('small');
  n.textContent = 'The Kiln OS plugin (kilnos-labs/kiln-sleigh): a Christmas game on the printer\'s screen with a phone as the gamepad. '
    + 'Start it with SLEIGH_START; it takes the Screen card until it ends. Its Moonraker part and game run in server/. '
    + 'Changing it restarts the printer';
  r.append(l, seg, n);
  body.appendChild(r);
}
