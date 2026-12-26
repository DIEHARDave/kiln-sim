// The Flashforge Creator 5 Pro, built procedurally from what the unit's
// photos and configuration show (docs/c5-docks.md): the door on the -Y
// face (looking in, you look along +Y); the four tool docks on the right
// side wall (+X), T0 nearest the door; a CoreXY gantry whose beam runs
// along Y and moves in X, on smooth rods along the front and back, driven
// by two stacked toothed belts; the bed on arms riding three Z columns
// (lead screw, smooth rod, linear bearing): two against the closed left
// wall (-X) with the auxiliary fan's slots and the air filter between
// them, and one by the electronics bay under the docks (the chamber
// exhaust's and the heater's grilles, a low vent and the bed's cable chain);
// fans, vents and ports named as in Flashforge's manual diagrams, placed
// from the unit's photos where they differ; the shelf along the left wall. Sizes that matter for collisions come
// from src/emu/c5docks.js (DIM), the same numbers the sim checks moves
// against; the rest is styling.
//
// Printer coordinates (X right, Y away from the door, Z up) map to three as
// x = X, y = height, z = -Y. The head's origin is the probe pin's tip at
// height nozzleY; a tool's nozzle hangs DIM.drop below it. The bed's top
// is at nozzleY - Z: it meets the pin at Z 0 and a held tool's nozzle at
// Z = drop, as on the printer (Klipper's Z 0 is the pin).
//
// Copyright (C) 2026  Hunter Laux
// This file may be distributed under the terms of the GNU GPLv3 license.

import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { DIM, DOCKS, TOOL_FRONT } from '../emu/c5docks.js';
import type { PrinterProfile } from '../sim/profiles';
import { cableCurve, type Vec } from './cable';

const D = DIM;
// a dock's pins (-Y, +Y) and magnet over the docked nozzle (photos with a
// ruler, 12-19; drawing only)
const DOCK_PIN_H = [62, 72];
// their lengths: the +Y pin (the left one, facing the dock) is the higher and
// shorter one (the owner; 18 mm is a guess). The collision model keeps both at
// D.pinLength, the longer
const DOCK_PIN_L = [D.pinLength, 18];
// the gantry at each end, measured in from the door's (front) and the
// window's (back) glass (photos with a ruler from underneath, 12-19): each
// motor's belt leaves along one side of its pulley and comes back along the
// other, so two runs: the outer one about 10 mm in, the inner one about
// 32; the smooth rod between them, about 18 (17 and 19 in two shots), at
// the rail's height; the beam's end pulleys, one above the other, about 23
// and 48 in. The frame top reaches about 30 mm in over them (top-down
// photos: the band 34 mm deep from the outside face)
const BELT_OUT = 10;
const BELT_INNER = 32;
const ROD_IN = [18, 18];
const RIM_IN = [30, 30];
const BEAM_PULLEY_IN = [23, 48];
// the two belts also run along opposite sides of the beam, their end
// pulleys offset in X as well, so neither belt touches the other's pulley
// (the owner; photo from underneath: about 25 mm apart in X): belt A on the
// -X side, belt B on the +X side (which way round is a guess)
const BELT_DX = { A: -12, B: 12 };
const DOCK_SENSOR_H = 55; // the dock's tool-present sensor (the owner); the tool's disc faces it
const DOCK_FAN_H = 35; // the nozzle fan's cutout in the dock, the intake on the tool's back
// The cables (the owner's photos, 12-20): each tool has a bundle of two 5 mm
// black cords and its PTFE tube, clipped together every 60-100 mm, straight
// up out of a boot on the tool's top near its dock-side edge; the other end
// in pockets in the top of the frame's +X rail, 17.5 mm in from its outer
// edge: the cords' housing (a plain block, then a ribbed strain relief,
// both standing up) 8 mm in front of the dock's center, the tube's coupler
// 10 mm behind it. The carriage's own cable (one, about 8 mm) rises
// straight out of a boot on the carriage's top behind the beam to an elbow
// boot at the back end of the same row, its cuff leaning about 35° in.
// They are semi-rigid: they bow, they don't flop (the owner), so each is
// drawn as a curve of fixed length between its fittings (cable.ts).
// Lengths are estimates: a docked tool's loop stands about 190-245 mm over
// the frame (photos, the manual's drawing)
const PORT_IN = 17.5; // the tools' ports, in from the rail's outer edge
const CPORT_IN = 20; // the carriage cable's port
const HOUSING = [44, 37]; // the cords' housing: plain, then the ribbed relief
const COUPLER_H = 18; // the tube's coupler over the rail
const BOOT_U = 12; // the tool's boot, from its nozzle toward the docks
const BOOT_H = 25; // the tool's boot's height over its top
// Docked, a bundle stands as a teardrop loop along the dock row (the
// user's photo with the lid on): the leg out of the tool leans toward +Y,
// the leg into the rail toward -Y, the bulb wider than the docks' pitch so
// neighbors interleave. The lean (as a slope from vertical) fades out as
// the held tool goes away from its dock, between LEAN_NEAR and LEAN_FAR mm
const LEAN = 0.55; // about 29°
const LEAN_NEAR = 40, LEAN_FAR = 160;
const BUNDLE_LEN = 500; // a tool's bundle, boot to rail: its docked loop 240 mm over the frame (photos: 190-245), never taut over the travel
// the bundle's strands: [offset across the tool (v), radius, offset at the
// rail from the dock's center, PTFE]
const STRANDS: [number, number, number, boolean][] = [
  [-5.5, 2.5, -10.5, false],
  [-0.5, 2.5, -5.5, false],
  [11, 2, 10, true],
];
const CORD_V = -3; // the cords' boot, across the tool
const PTFE_V = 11; // the tube's clip
const PTFE_TOP = 96; // the clip's top over the nozzle
// the carriage cable's boot (u, v; ruler photos): behind the beam, 21 mm
// from the body's back edge, on the side away from the fork's wider prong
const CBOOT = [-53, 16.5];
// the beam's width (ruler photos: about 22, 20-24)
const BEAM_W = 22;
// The carriage (the owner's ruler photos, 12-20): its back face 78.6 tall
// under the rail, the lower 16 a separate cover; the fork 62 wide at its
// root and about 51 at its tips (v, the -v prong the wider), its slot
// 20.5 wide ending about 12 mm behind the nozzle
const CARRIAGE = { backH: 78.6, coverH: 16, forkRoot: [-33.9, 28.0], forkTip: [-27.9, 23.1], slot: 20.5, slotEnd: -12 };
const CBOOT_H = [30, 38]; // its rigid boot, then its ribbed relief
const CABLE_LEN = 470; // the carriage's cable, relief to elbow (estimate: it must reach the far corner, 455 mm straight; by its port it then just touches the lid)

const C = {
  body: 0x60656d,
  bodyDark: 0x2c2f35,
  black: 0x17191d,
  rail: 0xaab1bc,
  beam: 0x1d2025,
  bedPlate: 0x3a3e45,
  bedSurface: 0xb8924f, // textured PEI
  belt: 0x15171b,
  brass: 0xc9a14a,
  silver: 0xc4c8ce,
  alu: 0xd5d8dc, // the coupling plates
  screw: 0x9aa1ab,
  tube: 0x121417,
  ptfe: 0xe8eaec,
  shell: 0x8d929a, // the tools' and the carriage's gray covers
  wall: 0x7b8088, // the dock wall's molding
  magnet: 0x4a3a34,
  accent: 0x88c0d0,
  led: 0x35e0e6, // a tool's cyan light
  warn: 0xf2c230,
};

const SPOOLS = [0xd2702e, 0x5d7a55, 0x8f84d6, 0xc3c5c8];

// Merges static geometry per material into one mesh each
class Batch {
  private parts = new Map<THREE.Material, THREE.BufferGeometry[]>();

  add(geom: THREE.BufferGeometry, mat: THREE.Material, matrix?: THREE.Matrix4): void {
    if (matrix) geom.applyMatrix4(matrix);
    const list = this.parts.get(mat) ?? [];
    list.push(geom);
    this.parts.set(mat, list);
  }

  // An axis-aligned box from printer-coordinate extents
  box(mat: THREE.Material, x0: number, x1: number, y0: number, y1: number, h0: number, h1: number): void {
    const g = new THREE.BoxGeometry(Math.abs(x1 - x0), Math.abs(h1 - h0), Math.abs(y1 - y0));
    g.translate((x0 + x1) / 2, (h0 + h1) / 2, -(y0 + y1) / 2);
    this.add(g, mat);
  }

  // A vertical cylinder at printer X, Y from height h0 to h1
  cyl(mat: THREE.Material, r: number, X: number, Y: number, h0: number, h1: number, seg = 12): void {
    const g = new THREE.CylinderGeometry(r, r, h1 - h0, seg);
    g.translate(X, (h0 + h1) / 2, -Y);
    this.add(g, mat);
  }

  // A cylinder along printer X from x0 to x1, at Y and height h
  cylX(mat: THREE.Material, r: number, x0: number, x1: number, Y: number, h: number, seg = 12): void {
    const g = new THREE.CylinderGeometry(r, r, Math.abs(x1 - x0), seg).rotateZ(Math.PI / 2);
    g.translate((x0 + x1) / 2, h, -Y);
    this.add(g, mat);
  }

  // A sphere at printer X, Y, height h
  ball(mat: THREE.Material, r: number, X: number, Y: number, h: number): void {
    this.add(new THREE.SphereGeometry(r, 12, 8).translate(X, h, -Y), mat);
  }

  // A geometry placed at a three-space position with a rotation
  place(geom: THREE.BufferGeometry, mat: THREE.Material, x: number, y: number, z: number, rx = 0, ry = 0, rz = 0): void {
    const m = new THREE.Matrix4().compose(
      new THREE.Vector3(x, y, z),
      new THREE.Quaternion().setFromEuler(new THREE.Euler(rx, ry, rz)),
      new THREE.Vector3(1, 1, 1),
    );
    this.add(geom, mat, m);
  }

  into(group: THREE.Object3D, renderOrder = 0): void {
    for (const [mat, list] of this.parts) {
      const geoms = list.map((g) => (g.index ? g.toNonIndexed() : g));
      for (const g of geoms) for (const k of Object.keys(g.attributes)) if (!['position', 'normal', 'uv'].includes(k)) g.deleteAttribute(k);
      const merged = mergeGeometries(geoms, false);
      if (!merged) continue;
      const mesh = new THREE.Mesh(merged, mat);
      mesh.renderOrder = renderOrder;
      group.add(mesh);
    }
    this.parts.clear();
  }
}

function mat(color: number, extra: Partial<THREE.MeshStandardMaterialParameters> = {}) {
  return new THREE.MeshStandardMaterial({ color, roughness: 0.6, metalness: 0.2, ...extra });
}

function glass(color: number, opacity: number) {
  return new THREE.MeshStandardMaterial({
    color,
    transparent: true,
    opacity,
    roughness: 0.08,
    metalness: 0.1,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
}

// A fan: a frame ring and blades turning about the local y axis
function makeFan(radius: number, frameM: THREE.Material, bladeM: THREE.Material, blades = 7): { fan: THREE.Group; rotor: THREE.Group } {
  const fan = new THREE.Group();
  const b = new Batch();
  b.add(new THREE.TorusGeometry(radius, radius * 0.1, 6, 24).rotateX(Math.PI / 2), frameM);
  b.add(new THREE.CylinderGeometry(radius * 0.3, radius * 0.3, radius * 0.22, 14), frameM);
  b.add(new THREE.BoxGeometry(radius * 2, radius * 0.06, radius * 0.08).translate(0, -radius * 0.14, 0), frameM);
  b.add(new THREE.BoxGeometry(radius * 0.08, radius * 0.06, radius * 2).translate(0, -radius * 0.14, 0), frameM);
  b.into(fan);
  const rotor = new THREE.Group();
  const bb = new Batch();
  for (let i = 0; i < blades; i++) {
    const g = new THREE.BoxGeometry(radius * 0.32, radius * 0.05, radius * 0.66);
    g.rotateZ(0.45);
    g.translate(0, 0, radius * 0.55);
    g.rotateY((i / blades) * Math.PI * 2);
    bb.add(g, bladeM);
  }
  bb.into(rotor);
  fan.add(rotor);
  return { fan, rotor };
}

// A slab x0..x1 over y0..y1, z0..z1 with rectangular openings
// [y0, y1, z0, z1] cut through it (a grid of boxes around them)
function slab(b: Batch, m: THREE.Material, x0: number, x1: number, y0: number, y1: number, z0: number, z1: number, holes: number[][]): void {
  const hs = holes
    .map(([a, c, d, e]) => [Math.max(a, y0), Math.min(c, y1), Math.max(d, z0), Math.min(e, z1)])
    .filter((h) => h[0] < h[1] && h[2] < h[3]);
  const ys = [...new Set([y0, y1, ...hs.flatMap((h) => [h[0], h[1]])])].sort((a, c) => a - c);
  const zs = [...new Set([z0, z1, ...hs.flatMap((h) => [h[2], h[3]])])].sort((a, c) => a - c);
  for (let i = 0; i < ys.length - 1; i++) {
    let start: number | null = null;
    for (let j = 0; j < zs.length - 1; j++) {
      const yc = (ys[i] + ys[i + 1]) / 2, zc = (zs[j] + zs[j + 1]) / 2;
      const open = hs.some((h) => yc > h[0] && yc < h[1] && zc > h[2] && zc < h[3]);
      if (!open && start === null) start = zs[j];
      if ((open || j === zs.length - 2) && start !== null) {
        b.box(m, x0, x1, ys[i], ys[i + 1], start, open ? zs[j] : zs[j + 1]);
        start = null;
      }
    }
  }
}

// A lead screw's thread: a helix around the axis
class Helix extends THREE.Curve<THREE.Vector3> {
  constructor(private r: number, private length: number, private pitch: number) {
    super();
  }

  getPoint(t: number, target = new THREE.Vector3()): THREE.Vector3 {
    const a = ((t * this.length) / this.pitch) * Math.PI * 2;
    return target.set(this.r * Math.cos(a), t * this.length, this.r * Math.sin(a));
  }
}

// The belts' teeth: a stripe every 2 mm (GT2)
function toothTexture(): THREE.Texture {
  const c = document.createElement('canvas');
  c.width = 16;
  c.height = 4;
  const g = c.getContext('2d')!;
  g.fillStyle = '#15171b';
  g.fillRect(0, 0, 16, 4);
  g.fillStyle = '#3a3e46';
  g.fillRect(0, 0, 7, 4);
  const t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

export class Creator5Model {
  root = new THREE.Group();
  /** The USB camera (the Camera card): at the front, under the gantry, so the
   *  bed, the head and the docks show with the bed up or down.
   *  Model coordinates (x, height, -Y) */
  chamberCam = { pos: [128, 430, 60], look: [128, 300, -140], fov: 75 };
  bed = new THREE.Group();
  beam = new THREE.Group();
  head = new THREE.Group();
  bedHeat: THREE.MeshStandardMaterial;
  nozzleTip: THREE.MeshStandardMaterial;
  fanBlades!: THREE.Group;
  nozzleY: number;
  /** the printed part's height in the bed group: the toolhead's Z counts the tool's drop */
  partY = -D.drop;

  private docked: THREE.Group[] = [];
  private dockTubes: THREE.Mesh[] = [];
  private chamberFans: THREE.Group[] = [];
  // the Pro's enclosure: the door, the back panel, the hood, the chamber
  // fans (setPro)
  private proParts = new THREE.Group();
  // the owner's purge bin and wiper pad (setPurgeBin)
  private purgeParts = new THREE.Group();
  // the chamber light (Kiln's [led chamber_led]): its bar's glow and the
  // light it throws, as bright as klippy has the LED
  private lightBar!: THREE.MeshStandardMaterial;
  private lamp!: THREE.PointLight;
  private lightLevel = -1;
  private pulleys: THREE.Group[] = [];
  private belts: THREE.Mesh[] = [];
  private chain!: THREE.InstancedMesh;
  private activeTube!: THREE.Mesh;
  private activePtfe!: THREE.Mesh;
  private headCable!: THREE.Mesh;
  private tubeAt = new THREE.Vector3(NaN, NaN, NaN);
  private activeTool = new THREE.Group();
  private tubeM = mat(C.tube, { roughness: 0.7, metalness: 0 });
  private ptfeM = mat(0xe8e4d8, { roughness: 0.5, metalness: 0 }); // the PTFE tubes
  private clipM = mat(0x2f6fd8, { roughness: 0.5, metalness: 0 }); // the tubes' push-fit clips
  private M = {
    body: mat(C.body, { metalness: 0.35, roughness: 0.5 }),
    bodyDark: mat(C.bodyDark, { metalness: 0.3, roughness: 0.5 }),
    black: mat(C.black, { roughness: 0.55, metalness: 0.15 }),
    rail: mat(C.rail, { metalness: 0.9, roughness: 0.18 }),
    beam: mat(C.beam, { metalness: 0.5, roughness: 0.4 }),
    brass: mat(C.brass, { metalness: 0.9, roughness: 0.3 }),
    silver: mat(C.silver, { metalness: 0.85, roughness: 0.3 }),
    alu: mat(C.alu, { metalness: 0.8, roughness: 0.35 }),
    screw: mat(C.screw, { metalness: 0.9, roughness: 0.3 }),
    ptfe: mat(C.ptfe, { roughness: 0.4, metalness: 0 }),
    shell: mat(C.shell, { roughness: 0.45, metalness: 0.1 }),
    wall: mat(C.wall, { roughness: 0.5, metalness: 0.2 }),
    magnet: mat(C.magnet, { roughness: 0.6, metalness: 0.5 }),
    hole: mat(0x050506, { roughness: 1, metalness: 0 }),
    fanBlade: mat(0x4a505a, { roughness: 0.5 }),
    led: mat(C.led, { emissive: new THREE.Color(C.led), emissiveIntensity: 1.4 }),
    warn: mat(C.warn, { roughness: 0.5, metalness: 0, side: THREE.DoubleSide }),
  };

  // layout (printer coordinates, mm)
  private X0: number; // the left wall (-X), inside
  private WALL: number; // the dock wall's face (+X): the docked tools' backs
  private X1: number; // the right side, inside (behind the dock wall)
  private Yf: number; // the door (-Y), inside
  private Yb: number; // the back wall (+Y), inside
  // the case's outside at the front and back: the door's and the window's
  // glass about flush with it (photos with a ruler from the top and from
  // underneath, 12-19)
  private get OYf(): number {
    return this.Yf - 4;
  }
  private get OYb(): number {
    return this.Yb + 4;
  }
  private readonly BASE = 60; // top of the base cabinet
  // the electronics bay's face under the docks: in one plane with the end
  // steps' faces (D.stepX), the docked nozzles' clips just in front of it
  // (photos with a ruler, 12-19; it was 292, read from an earlier photo,
  // which a tool held at stock's purge spot would have hit)
  private readonly BAY = D.stepX;
  // the left wall's shroud face: the front edge of the shelf along the left
  // wall, about 34 mm past the sheet's -X edge (photos with a ruler)
  private readonly SX0 = D.sheet[0] - D.shelfGap;
  private LOW: number; // top of the lower body, where the hood sits
  private TOP: number; // top of the hood
  private railY: number; // height of the beam and its rods
  private readonly BEAM_DX = -33; // the beam's center from the nozzle, in X (ruler photos: its edges at about -22 and -44)
  private hA: number; // belt planes (stacked)
  private hB: number;
  private xm: number; // the motors' X (right end, the docks' side)
  private xi: number; // the idlers' X (left end)
  private yl: number; // the belts' outer runs along X: front and back
  private yr: number;
  private ylI: number; // and their inner runs
  private yrI: number;
  private zCols: [number, number, number][]; // X, the screw's Y, the rod's Y offset
  private chainAt = { x: 0, y: 0, h0: 0, r: 11, len: 300, pitch: 9 };

  constructor(profile: PrinterProfile) {
    const [, y0] = profile.min;
    const [, y1, zMax] = profile.max;
    this.WALL = Math.min(...DOCKS.map(([x]) => x)) + TOOL_FRONT;
    this.X0 = this.SX0 - D.shelfDepth; // the shelf about 42 mm deep (ruler)
    // the right side's inside, behind the dock wall: the case's outside is
    // about 33 mm past the dock wall's face (the docked tools' backs) and
    // about 53 mm past the end steps' faces (photos with a ruler from the
    // outer edge at both end corners, 12-19: 32-33 and 52-55 mm; it was 18
    // mm, too thin); the outer skin 4 mm (OX1)
    this.X1 = this.WALL + 29;
    // the door's (glass's) inside: each end step runs about 71 mm from the
    // glass to its dock-side face, the same at both ends (photos with a ruler
    // touching the glass, 12-19; it was a guessed 45 mm past Y min, 14 mm
    // too deep)
    const frontStep = DOCKS[0][1] - D.toolWidth / 2 - D.stepGap;
    this.Yf = frontStep - 71;
    // the back wall's (window's) inside, the same way (it was a guessed
    // 76 mm past the sheet's back edge, 25 mm too deep)
    const backStep = DOCKS[DOCKS.length - 1][1] + D.toolWidth / 2 + D.lever + D.backStepGap;
    this.Yb = backStep + 71;
    this.nozzleY = this.BASE + 40 + zMax;
    this.railY = this.nozzleY + 112;
    // the frame's top plate just over the gantry's rods: the gantry is in
    // the frame, only the cables and filament tubes rise into the lid (photos)
    this.LOW = this.railY + 26;
    this.TOP = this.LOW + 254; // the lid about 10 in tall (the owner)
    // the belts run under the beam (photos: a flanged idler below each of
    // its end blocks), one above the other, both under the dock end's top
    // plate: the motors' pulleys sit just under it, the motors above it
    // (photo of the back end step, 12-19)
    this.hA = this.railY - 34;
    this.hB = this.railY - 45;
    // the XY motors stand at the right end, behind the end steps' upper
    // blocks (the shrouds) beside the tool changer, only their pulleys out
    // in the open corner between a shroud and the end wall (the owner;
    // photos with a ruler: the pulley about 20 mm in from the back glass);
    // the idlers at the left end
    this.xm = D.stepX + 23;
    this.xi = this.X0 + 25;
    // the belts' runs, close to the door's and the window's glass (the
    // user: farther out than 18 mm; BELT_OUT, BELT_INNER)
    this.yl = this.Yf + BELT_OUT;
    this.yr = this.Yb - BELT_OUT;
    this.ylI = this.Yf + BELT_INNER;
    this.yrI = this.Yb - BELT_INNER;
    // the Z columns: two against the left wall, one between the bed and the
    // docks (photos: a lead screw and a smooth rod in a channel each). On
    // the left the rod is behind the screw; on the dock side it is on the
    // door side, the cable chain past it (top-down photo: screw ~Y 123,
    // rod ~96, chain ~68)
    this.zCols = [
      [this.SX0 - 8, 20, 24], // 8 mm behind the shroud's face
      [this.SX0 - 8, 210, 24],
      // inset 8 mm behind the bay's face like the left two behind the
      // shroud's; the bed's arm reaches back to it (the owner)
      [this.BAY + 8, 123, -27],
    ];
    void y0;
    void y1;
    this.bedHeat = mat(C.bedSurface, { roughness: 0.85, metalness: 0.15, emissive: new THREE.Color(0xff3300), emissiveIntensity: 0 });
    this.nozzleTip = mat(C.brass, { metalness: 0.9, roughness: 0.25, emissive: new THREE.Color(0xff4500), emissiveIntensity: 0 });

    this.buildEnclosure();
    this.buildChamber();
    this.buildBed();
    this.buildZ();
    this.buildGantry();
    this.buildDocks();
    this.buildPurgeWiper();
    this.buildHeads();
    this.buildSpools();
    this.root.add(this.bed, this.beam, this.head);
  }

  private buildEnclosure(): void {
    const { X0, X1, Yf, Yb, BASE, LOW, TOP, M } = this;
    const b = new Batch();
    const t = 22; // corner post size
    const OX0 = X0 - 4;
    const OX1 = X1 + 4;
    const { OYf, OYb } = this;
    const band = 46; // the gray band over the door
    // base cabinet and feet
    // (with a well under the dock-side column's pocket: bayPocket)
    {
      const [p0, p1, , w0, w1] = this.bayPocket();
      b.box(M.body, OX0 - t, w0, OYf, OYb, 10, BASE);
      b.box(M.body, w1, OX1, OYf, OYb, 10, BASE);
      b.box(M.body, w0, w1, OYf, p0, 10, BASE);
      b.box(M.body, w0, w1, p1, OYb, 10, BASE);
      b.box(M.hole, w0, w1, p0, p1, 10, 11);
    }
    b.box(M.bodyDark, OX0 - t + 6, OX1 - 6, OYf - 1, OYf + 2, 16, BASE - 8);
    for (const x of [OX0, OX1 - 30]) for (const y of [OYf + 30, OYb - 30]) b.cyl(M.black, 14, x, y, 0, 10, 12);
    // corner posts
    for (const x of [OX0 - t / 2, OX1 - t / 2]) for (const y of [OYf + t / 2, OYb - t / 2]) b.box(M.body, x - t / 2, x + t / 2, y - t / 2, y + t / 2, BASE, LOW);
    // top rim; the band over the door (-Y)
    // the frame's top over the door and the window reaches in over the
    // belts and the gantry's rods (photos from underneath, 12-19)
    b.box(M.body, OX0 - t, OX1, OYf, Yf + RIM_IN[0], LOW - band, LOW);
    b.box(M.body, OX0 - t, OX1, Yb - RIM_IN[1], OYb, LOW - 16, LOW);
    b.box(M.body, OX0 - t, X0, OYf, OYb, LOW - 16, LOW);
    // the right strip of the frame's top, from the dock wall's face to the
    // outside (33 mm): a 3 mm gray lip, a black inset panel with the tools'
    // cable pockets, a thin outer rim (top-down photo with a ruler)
    b.box(M.body, this.WALL, OX1, OYf, OYb, LOW - 16, LOW);
    b.box(M.bodyDark, this.WALL + 3, OX1 - 2, Yf + RIM_IN[0], Yb - RIM_IN[1], LOW, LOW + 0.4);
    // closed panels: left (-X), right (+X, behind the docks, the spools
    // hang on it); the back (+Y) has a fixed window about the door's size
    b.box(M.body, OX0 - t, X0, OYf + t, OYb - t, BASE, LOW - 16);
    // the left side (-X), outside (manual diagram, scaled by its depth): the
    // chamber cooling intake, a rectangular perforated grille low past the
    // middle, feeding the air filter inside; the USB port low by the front
    {
      const len = OYb - OYf, f = (u: number) => OYf + u * len, xo = OX0 - t;
      const [y0, y1, z0, z1] = [f(0.54), f(0.7), 86, 127];
      b.box(M.hole, xo - 0.3, xo + 1, y0, y1, z0, z1);
      for (let z = z0 + 2; z < z1 - 3; z += 5) for (let y = y0 + 2; y < y1 - 3; y += 5) b.box(M.body, xo - 1, xo + 1, y, y + 1.6, z, z + 1.6);
      b.box(M.black, xo - 0.5, xo + 1, f(0.1), f(0.135), 18, 30);
    }
    slab(b, M.body, X1, OX1, OYf + t, OYb - t, BASE, LOW - 16, this.sideGrilles());
    // the Pro's enclosure (setPro): the back panel, the door, the hood
    const p = new Batch();
    const wx0 = OX0 + 6, wx1 = OX1 - t - 46, wh0 = BASE + 18, wh1 = LOW - 56;
    p.box(M.body, X0, X1, Yb, OYb, BASE, wh0);
    p.box(M.body, X0, X1, Yb, OYb, wh1, LOW - 16);
    p.box(M.body, X0, wx0, Yb, OYb, wh0, wh1);
    p.box(M.body, wx1, X1, Yb, OYb, wh0, wh1);
    for (const [a0, a1, c0, c1] of [[wx0, wx1, wh1 - 2, wh1], [wx0, wx1, wh0, wh0 + 2], [wx0, wx0 + 2, wh0, wh1], [wx1 - 2, wx1, wh0, wh1]])
      p.box(M.black, a0, a1, OYb - 3, OYb, c0, c1);
    // the door on -Y: dark frame, glass (below), hinges at -X, handle at +X
    const dx0 = OX0;
    const dx1 = OX1 - t - 40; // the stile under the screen is wider
    const dh0 = BASE + 18;
    const dh1 = LOW - band;
    const dy = OYf;
    b.box(M.body, dx1, OX1 - t, OYf, OYf + 4, BASE, dh1);
    b.box(M.body, dx0, OX1 - t, OYf, OYf + 4, BASE, dh0);
    // the door: a frameless glass panel with a thin dark edge (below, in
    // glass), hung on two bent black brackets: each comes out of a pocket
    // in the left post, bends around the glass's edge and ends in a clamp
    // block with two screws on its face (photos)
    for (const [a0, a1, c0, c1] of [[dx0, dx1, dh1 - 2, dh1], [dx0, dx1, dh0, dh0 + 2], [dx0, dx0 + 2, dh0, dh1], [dx1 - 2, dx1, dh0, dh1]])
      p.box(M.black, a0, a1, dy - 4, dy - 1, c0, c1);
    for (const h of [dh0 + 40, dh1 - 70]) {
      p.box(M.hole, dx0 - 2, dx0 + 6, OYf, OYf + 10, h - 4, h + 34); // the pocket
      p.box(M.black, dx0 - 1, dx0 + 1.5, dy - 6, OYf + 8, h, h + 30); // bracket into the post
      p.box(M.black, dx0 - 1, dx0 + 14, dy - 7, dy - 5, h, h + 30); // around the edge, over the glass
      p.box(M.black, dx0 + 4, dx0 + 22, dy - 12, dy - 7, h + 3, h + 27); // clamp block
      for (const hh of [h + 9, h + 21]) p.place(new THREE.CylinderGeometry(2, 2, 1, 10).rotateX(Math.PI / 2), M.screw, dx0 + 13, hh, -(dy - 12.5));
    }
    p.box(M.silver, dx1 - 30, dx1 - 20, dy - 14, dy - 4, (dh0 + dh1) / 2 - 45, (dh0 + dh1) / 2 + 45);
    // the right side (+X), where the spools hang (photos): a recessed vent
    // strip (the extruder cooling vent, manual) with the four numbered
    // filament inlets, white oval grommets,
    // evenly along it; perforated grilles lower down; on the frame's top
    // over the docks a ledge with a cable port and a tube port per tool
    const vh = LOW - 95;
    b.box(M.hole, OX1 - 1, OX1 + 0.2, OYf + t + 20, OYb - t - 20, vh - 9, vh + 9);
    for (let y = OYf + t + 26; y < OYb - t - 26; y += 6) b.box(M.bodyDark, OX1 - 1, OX1 + 0.8, y, y + 3, vh - 7, vh + 7);
    for (let i = 0; i < 4; i++) {
      const y = this.inletY(i);
      b.place(new THREE.TorusGeometry(6, 2.6, 8, 16).rotateY(Math.PI / 2).scale(1, 1.4, 1), this.ptfeM, OX1 + 1, vh, -y);
    }
    // two hexagon-perforated grilles: a large one ahead of the middle, one
    // toward the back; four silver badges where the spool holders clip in,
    // near the front and back edges, upper and lower (photos)
    // (sideGrilles): the perforation over a cavity through the panel and
    // the bay's outer skin, the fan in it
    const len = OYb - OYf, f = (u: number) => OYf + u * len;
    for (const [gi, [y0, y1, z0, z1, r]] of this.sideGrilles().entries()) {
      let row = 0;
      for (let z = z0 + 2; z < z1 - 4; z += 6, row++) for (let y = y0 + 2 + (row % 2 ? 3 : 0); y < y1 - 4; y += 6)
        b.box(M.body, OX1 - 1, OX1, y, y + 1.6, z, z + 1.6);
      const fan = makeFan(r, M.black, M.fanBlade);
      fan.fan.rotation.z = Math.PI / 2;
      fan.fan.position.set(X1 - 6, (z0 + z1) / 2, -(y0 + y1) / 2);
      // the chamber exhaust fan (the first) on a Pro only; the power supply's on both
      (gi === 0 ? this.proParts : this.root).add(fan.fan);
      this.chamberFans.push(fan.rotor);
    }
    // along the bottom: the communication (network) port toward the front,
    // the PCB cooling vent's slots past the middle, the yellow label, the
    // power switch and the mains inlet toward the back (same photo,
    // perspective-corrected; heights from the floor, the cabinet's bottom
    // edge at 10)
    b.box(M.black, OX1 - 1, OX1 + 0.5, f(0.113), f(0.14), 21, 34);
    for (let i = 0; i < 16; i++) {
      const y = f(0.57) + (i * (f(0.67) - f(0.57))) / 16;
      b.box(M.hole, OX1 - 1, OX1 + 0.5, y, y + 1.6, 82, 93);
    }
    b.box(M.warn, OX1 - 1, OX1 + 0.5, f(0.7), f(0.736), 12, 41);
    b.box(M.black, OX1 - 1, OX1 + 0.5, f(0.736), f(0.857), 12, 43);
    b.box(M.bodyDark, OX1 - 1, OX1 + 1.5, f(0.749), f(0.765), 19, 36); // the switch
    b.box(M.hole, OX1 - 1, OX1 + 1, f(0.8), f(0.854), 12, 41); // the inlet
    for (const [y, h] of this.mounts()) {
      b.place(new THREE.CapsuleGeometry(6, 34, 4, 10).rotateZ(0), M.silver, OX1 + 0.2, h, -y, 0, 0, 0);
    }
    b.box(M.bodyDark, X1, OX1, OYf + t, OYb - t, LOW, LOW + 3); // the ledge
    // the rail's ports (PORT_IN): per tool the cords' housing and ribbed
    // relief, the tube's coupler; the carriage cable's elbow boot at the end
    for (let i = 0; i < 4; i++) {
      const px = this.portX(), y = this.portY(i);
      b.box(M.black, px - 9, px + 9, y - 17, y + 1, LOW, LOW + 3); // the 2-screw flange
      for (const s of [-1, 1]) b.cyl(M.silver, 1.6, px + s * 6, y - 8 + s * 6, LOW + 3, LOW + 4, 8);
      // brushed metal, the relief too (the owner's photo with the lid on)
      b.box(M.silver, px - 5, px + 5, y - 15, y - 1, LOW + 3, LOW + HOUSING[0]);
      b.box(M.silver, px - 3.5, px + 3.5, y - 13, y - 3, LOW + HOUSING[0], LOW + HOUSING[0] + HOUSING[1]);
      for (let h = LOW + HOUSING[0] + 1; h < LOW + HOUSING[0] + HOUSING[1]; h += 3.5) b.box(M.silver, px - 4.5, px + 4.5, y - 14, y - 2, h, h + 1.6);
      b.cyl(M.silver, 5, px, y + 10, LOW, LOW + COUPLER_H, 12);
      b.cyl(M.bodyDark, 6, px, y + 10, LOW + COUPLER_H - 5, LOW + COUPLER_H - 3, 12);
    }
    {
      const [cx, cy, cz] = this.cablePort();
      const px = this.X1 + 4 - CPORT_IN, py = DOCKS[3][1] + 10 + 28;
      b.box(M.black, px - 8, px + 8, py - 8, py + 8, LOW, LOW + 8);
      b.box(M.black, px + 6, px + 14, py - 4, py + 4, LOW, LOW + 3); // its screw's tab
      b.cyl(M.silver, 1.6, px + 11, py, LOW + 3, LOW + 4, 8);
      // the cuff, leaning like the cable out of it
      const cuff = new THREE.Vector3(cx - px, cz - (LOW + 8), -(cy - py));
      const g = new THREE.CylinderGeometry(6, 7, cuff.length(), 12).translate(0, cuff.length() / 2, 0);
      g.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), cuff.clone().normalize()));
      b.place(g, M.black, px, LOW + 8, -py);
    }
    // the screen: on the band over the door, at its +X end, tilted back
    const sx = OX1 - 70;
    const sh = LOW - band / 2;
    b.place(new THREE.BoxGeometry(92, 54, 10), M.black, sx, sh, -(OYf - 6), -0.25, 0, 0);
    const face = mat(0x1d3550, { emissive: new THREE.Color(0x2b6aa0), emissiveIntensity: 0.25 });
    b.place(new THREE.BoxGeometry(80, 44, 1), face, sx, sh - 1.2, -(OYf - 11.2), -0.25, 0, 0);
    // hood: thin dark edges
    const e = 6;
    const HX0 = OX0 - t;
    for (const x of [HX0, OX1 - e]) for (const y of [OYf, OYb - e]) p.box(M.bodyDark, x, x + e, y, y + e, LOW, TOP);
    for (const h of [LOW, TOP - e]) {
      p.box(M.bodyDark, HX0, OX1, OYf, OYf + e, h, h + e);
      p.box(M.bodyDark, HX0, OX1, OYb - e, OYb, h, h + e);
      p.box(M.bodyDark, HX0, HX0 + e, OYf, OYb, h, h + e);
      p.box(M.bodyDark, OX1 - e, OX1, OYf, OYb, h, h + e);
    }
    b.into(this.root);
    p.into(this.proParts);
    this.root.add(this.proParts);

    const g = new Batch();
    const door = glass(0x7d8e9e, 0.12);
    const hood = glass(0x2a2e35, 0.26);
    g.box(door, dx0 + 2, dx1 - 2, dy - 4, dy - 1, dh0 + 2, dh1 - 2);
    g.box(door, wx0 + 2, wx1 - 2, OYb - 3, OYb, wh0 + 2, wh1 - 2); // the back window, fixed
    g.box(hood, HX0 + e, OX1 - e, OYf, OYf + 2, LOW + e, TOP - e);
    g.box(hood, HX0 + e, OX1 - e, OYb - 2, OYb, LOW + e, TOP - e);
    g.box(hood, HX0, HX0 + 2, OYf + e, OYb - e, LOW + e, TOP - e);
    g.box(hood, OX1 - 2, OX1, OYf + e, OYb - e, LOW + e, TOP - e);
    g.box(hood, HX0 + e, OX1 - e, OYf + e, OYb - e, TOP - 2, TOP);
    g.into(this.proParts, 10);
  }

  /** The Creator 5 Pro's enclosure (src/c5model.ts): the door, the back panel and the hood; a Creator 5 has none */
  setPro(on: boolean): void {
    this.proParts.visible = on;
  }

  /** The owner's purge bin and wiper pad (Peripherals, third party): hung under the docks or not */
  setPurgeBin(on: boolean): void {
    this.purgeParts.visible = on;
  }

  // The ledge's ports over the docks (cable and tube of tool i), and the
  // filament inlet i on the right side, evenly along the side
  private portX(): number {
    return this.X1 + 4 - PORT_IN; // the rail's outer edge (OX1) less PORT_IN
  }
  private portY(i: number): number {
    return DOCKS[i][1];
  }
  // the carriage cable's elbow boot: one place past tool 3's coupler; the
  // top of its cuff (where the cable leaves it) and the cuff's direction
  private cablePort(): [number, number, number, Vec] {
    // the cuff: from its base on the boot (LOW + 8) 22 mm along its lean
    const dir: Vec = [-0.45, -0.35, 0.82], l = Math.hypot(...dir), x = this.X1 + 4 - CPORT_IN, y = DOCKS[3][1] + 10 + 28;
    return [x + (dir[0] / l) * 22, y + (dir[1] / l) * 22, this.LOW + 8 + (dir[2] / l) * 22, dir];
  }
  private inletY(i: number): number {
    const y0 = this.Yf + 40, y1 = this.Yb - 40;
    return y0 + ((i + 0.5) * (y1 - y0)) / 4;
  }

  // A grille in the electronics bay's face (-X): a rounded frame,
  // vertical bars and short staggered cross bars (photos: a brick
  // pattern), a fan behind it (the exhaust fan or the heater's) in a cavity
  // cut into the bay's face (buildChamber)
  private grille(b: Batch, y0: number, y1: number, h0: number, h1: number, fan: boolean): void {
    const { M } = this;
    const x = this.BAY;
    b.box(M.bodyDark, x - 3, x, y0 - 3, y0, h0 - 3, h1 + 3);
    b.box(M.bodyDark, x - 3, x, y1, y1 + 3, h0 - 3, h1 + 3);
    b.box(M.bodyDark, x - 3, x, y0, y1, h0 - 3, h0);
    b.box(M.bodyDark, x - 3, x, y0, y1, h1, h1 + 3);
    for (let y = y0 + 6; y < y1 - 2; y += 6.5) b.box(M.body, x - 2.5, x, y, y + 1.6, h0, h1);
    let row = 0;
    for (let h = h0 + 8; h < h1 - 2; h += 9, row++)
      for (let y = y0 + (row % 2 ? 3 : 6.5); y < y1 - 4; y += 13) b.box(M.body, x - 2.5, x, y, y + 6.5, h, h + 1.4);
    if (fan) {
      const f = makeFan(Math.min(y1 - y0, h1 - h0) / 2 - 3, M.black, M.fanBlade);
      f.fan.rotation.z = Math.PI / 2;
      f.fan.position.set(x + 7, (h0 + h1) / 2, -(y0 + y1) / 2);
      // the chamber's exhaust and heater fans: a Pro's (setPro)
      this.proParts.add(f.fan);
      this.chamberFans.push(f.rotor);
    }
  }

  // Inside: floor, the chamber light along the top of the left wall, the
  // left wall's shroud (Z column pockets, the auxiliary fan's slots, the air
  // filter, the shelf on top with the camera box), the electronics bay
  private buildChamber(): void {
    const { X0, X1, Yf, Yb, BASE, LOW, M } = this;
    const b = new Batch();
    {
      const [p0, p1, , w0, w1] = this.bayPocket();
      b.box(M.bodyDark, X0, w0, Yf, Yb, BASE, BASE + 2);
      b.box(M.bodyDark, w1, X1, Yf, Yb, BASE, BASE + 2);
      b.box(M.bodyDark, w0, w1, Yf, p0, BASE, BASE + 2);
      b.box(M.bodyDark, w0, w1, p1, Yb, BASE, BASE + 2);
    }
    // the box with a lens (possibly the camera) on the left shelf (the
    // shroud's top, below) at its door end (the owner, photos with a ruler)
    const st = this.nozzleY + D.shelfTop;
    // the chamber light: a long LED bar along the top of the left wall,
    // front to back, the side opposite the docks (the owner, photos)
    const light = mat(0xffffff, { emissive: new THREE.Color(0xeaf2ff), emissiveIntensity: 1.2 });
    this.lightBar = light as THREE.MeshStandardMaterial;
    // It rides above the tools, in the corner where the frame's top meets
    // the wall, its face turned 45 degrees down into the chamber (the owner);
    // between the gantry's two idlers in the left corners (Y +-22 of yl, yr)
    const lh = LOW - 3, bl = this.yr - this.yl - 48, bc = (this.yl + this.yr) / 2;
    b.place(new THREE.BoxGeometry(16, 8, bl), M.bodyDark, X0 + 8, lh, -bc, 0, 0, Math.PI / 4);
    b.place(new THREE.BoxGeometry(12, 2, bl - 8), light, X0 + 10.8, lh - 2.8, -bc, 0, 0, Math.PI / 4);
    const cx = X0 + 24;
    const cy = Yf + 20; // its lens looking into the chamber, toward the back
    b.box(M.shell, cx - 14, cx + 14, cy - 14, cy + 14, st, st + 28);
    b.place(new THREE.CylinderGeometry(4, 4, 2, 16).rotateZ(Math.PI / 2).rotateY(Math.PI / 4), M.hole, cx + 10, st + 14, -(cy + 10));
    b.cyl(mat(C.led, { emissive: new THREE.Color(0xffffff), emissiveIntensity: 0.8 }), 1, cx + 10, cy + 12, st + 6, st + 6.5, 8);
    // The left wall (-X) inside: a plastic shroud with the ducts behind it
    // and a pocket, open to the chamber, for each Z column (the owner: the
    // industrial design keeps the ductwork behind the shroud, the Z screws
    // inset into it). Its top is the left shelf (D.shelfGap, shelfDepth,
    // shelfTop: photos with a ruler), its face 8 mm past the columns' axes;
    // the bed's arms reach into the pockets. Photos along
    // the wall: the front pocket ends just behind its column's rod, the
    // back column's screw stands at the face's back edge
    const dh1 = this.nozzleY + D.shelfTop;
    const SX = this.SX0;
    const pockets = this.leftPockets();
    let from = Yf;
    for (const [p0, p1] of [...pockets, [Yb, Yb]]) {
      if (p0 > from) b.box(M.body, X0, SX, from, p0, BASE, dh1);
      from = p1;
    }
    // the auxiliary cooling fan (manual): a row of 12 slots along the top
    // of the face between the pockets (about 150 mm, photo with a ruler)
    const dy0 = pockets[0][1] + 2;
    const dy1 = pockets[1][0] - 2;
    const sw = (dy1 - dy0) / 12;
    for (let i = 0; i < 12; i++) b.box(M.hole, SX, SX + 0.4, dy0 + i * sw + 1.2, dy0 + (i + 1) * sw - 1.2, dh1 - 16, dh1 - 7);
    b.box(M.bodyDark, SX, SX + 1, dy0, dy1, dh1 - 18, dh1 - 16);
    // the air filter (manual) low on the face just behind the front pocket,
    // a perforated cover with a tab at its top (photos; the manual's
    // drawing has it higher): it recirculates the chamber's air through
    // the filter, or takes in cool air from the intake outside (the owner)
    {
      const fy0 = pockets[0][1] + 10, fy1 = fy0 + 70;
      const fz0 = BASE + 20, fz1 = BASE + 120;
      b.box(M.bodyDark, SX, SX + 3, fy0 + 12, fy0 + 30, fz1 + 4, fz1 + 9); // the tab
      b.box(M.bodyDark, SX, SX + 1.5, fy0 - 4, fy1 + 4, fz0 - 4, fz1 + 4);
      b.box(M.hole, SX + 1.5, SX + 1.8, fy0, fy1, fz0, fz1);
      for (let z = fz0 + 3; z < fz1 - 4; z += 6) for (let y = fy0 + 3; y < fy1 - 4; y += 6) b.box(M.bodyDark, SX + 1.5, SX + 2, y, y + 2.2, z, z + 2.2);
    }
    // the electronics bay under the docks (+X): its face about 305 mm from
    // the left columns at the floor (photos with a ruler). On the door side
    // of the dock-side Z column and its cable chain (top-down photo) two
    // grilles one above the other, the same width, the lower one shifted
    // toward the door: the chamber exhaust fan's above (out through the
    // large grille on the side), the chamber heating intake below (manual;
    // the heater draws in and blows out within the chamber, the owner);
    // below them a low vent by the sheet's front corner
    const BAY = this.BAY;
    // the dock-side column and the bed's cable chain stand in a pocket in
    // the bay's face (photos), the bay's ducts behind the face
    const bayTop = this.BASE + 2 + 300 - 3; // up to the nozzle shelf's underside (buildDocks)
    const [bp0, bp1, bpX] = this.bayPocket();
    // the bay's front and back parts: a skin with the grilles' cavities
    // facing the chamber, a solid core, a skin with the side grilles'
    // cavities facing out (+X), so the fans behind the grilles show
    const sk = 14, ins = this.bayGrilles(), outs = this.sideGrilles();
    for (const [y0, y1] of [[Yf, bp0], [bp1, Yb]]) {
      slab(b, M.body, BAY, BAY + sk, y0, y1, BASE, bayTop, ins);
      b.box(M.body, BAY + sk, X1 - sk, y0, y1, BASE, bayTop);
      slab(b, M.body, X1 - sk, X1, y0, y1, BASE, bayTop, outs);
    }
    b.box(M.body, bpX, X1, bp0, bp1, BASE, bayTop);
    for (const [y0, y1, z0, z1] of ins) b.box(M.hole, BAY + sk - 0.5, BAY + sk, y0, y1, z0, z1); // cavity backs
    for (const [y0, y1, z0, z1] of outs) b.box(M.hole, X1 - sk, X1 - sk + 0.5, y0, y1, z0, z1);
    for (const [y0, y1, z0, z1] of ins) this.grille(b, y0, y1, z0, z1, true);
    // the low vent: four slats, five openings (photos), by the block
    const [v0, v1, vz0, vz1] = [0, 46, BASE + 20, BASE + 38];
    b.box(M.hole, BAY - 0.6, BAY, v0, v1, vz0, vz1);
    for (let i = 1; i <= 4; i++) {
      const y = v0 + (i * (v1 - v0)) / 5;
      b.box(M.body, BAY - 3, BAY, y - 1.5, y + 1.5, vz0, vz1);
    }
    b.box(M.body, BAY - 3, BAY, v0 - 2, v1 + 2, vz0 - 2, vz0);
    b.box(M.body, BAY - 3, BAY, v0 - 2, v1 + 2, vz1, vz1 + 2);
    b.box(M.body, BAY - 3, BAY, v0 - 2, v0, vz0, vz1);
    b.box(M.body, BAY - 3, BAY, v1, v1 + 2, vz0, vz1);
    b.into(this.root);
    const lamp = new THREE.PointLight(0xf2f6ff, 0.55, 0, 0);
    lamp.position.set(X0 + 40, LOW - 50, -(Yf + Yb) / 2); // by the light bar
    this.root.add(lamp);
    this.lamp = lamp;
  }

  private buildBed(): void {
    const { M } = this;
    const b = new Batch();
    const [sx0, sx1, sy0, sy1] = D.sheet;
    const plateM = mat(C.bedPlate, { metalness: 0.6, roughness: 0.4 });
    // the carrier: a dark plate under the sheet with a strip past its +X
    // edge (carrierX) and the stops on it (photos)
    b.box(plateM, sx0 - 14, D.carrierX, sy0 - 14, sy1 + 10, -12, -1.5);
    b.box(M.black, sx0 + 30, sx1 - 30, sy0 + 30, sy1 - 30, -22, -12); // heater cover
    // the gray shelf on the docks' side (DIM.bedShelf), the cutout in its
    // outer half with the black strip: the shipping bracket's M3 hole, two
    // small ones and a screw at each end (photos with a ruler, 12-21)
    const S = D.bedShelf, sb = S.top - S.thick, sm = S.hole[0] - 6;
    const c0 = S.hole[1] - S.screws / 2 - 6, c1 = S.hole[1] + S.screws / 2 + 6;
    b.box(M.wall, S.x[0], sm, S.y[0], S.y[1], sb, S.top);
    b.box(M.wall, sm, S.x[1], S.y[0], c0, sb, S.top);
    b.box(M.wall, sm, S.x[1], c1, S.y[1], sb, S.top);
    b.box(M.black, sm, S.x[1], c0, c1, sb, S.top - 8);
    b.cyl(M.hole, 1.7, S.hole[0], S.hole[1], S.top - 8, S.top - 7.8, 12);
    for (const s of [-1, 1]) {
      b.cyl(M.hole, 1, S.hole[0], S.hole[1] + (s * S.screws) / 4, S.top - 8, S.top - 7.8, 10);
      b.cyl(M.silver, 2.7, S.hole[0], S.hole[1] + (s * S.screws) / 2, S.top - 8, S.top - 6, 12);
    }
    // the locating blocks around the sheet (top-down photo), an arrow on
    // each pointing away from the sheet
    for (const k of D.blocks) {
      b.box(M.wall, k.x[0], k.x[1], k.y[0], k.y[1], -8, k.h);
      const toSheet = k.x[0] > sx1 ? -1 : 1;
      const ax = (k.x[0] + k.x[1]) / 2, ay = (k.y[0] + k.y[1]) / 2;
      b.place(new THREE.CircleGeometry(2.5, 3).rotateX(-Math.PI / 2).rotateY(toSheet > 0 ? Math.PI : 0), M.warn, ax, k.h + 0.05, -ay);
    }
    // arms out to the three Z columns, a linear bearing on each rod, the
    // nut's block on each screw, the hot-surface mark on the arms
    for (const col of this.zCols) {
      const [X, Y, rd] = col;
      const left = X < 0;
      const ax0 = left ? X - 8 : sx1 - 20;
      const ax1 = left ? sx0 + 10 : X + 8;
      const pk = this.pocketOf(col); // each arm reaches into its column's pocket
      // On the dock side the column stops under the nozzle shelf (buildZ),
      // so its carriage rides lower: a bracket down from the bed's +X edge,
      // the arm 42-60 mm under the bed's top, the bearing's top 36 mm under
      // it (at Z -2 still under the column's top block)
      // on the left the columns stop under the shelf: the carriage's
      // bearing top 22 mm under the bed's top keeps under their top blocks
      const d = left ? 16 : 28;
      if (!left) b.box(M.black, D.carrierX - 3, D.carrierX + 7, pk[0] + 2, pk[1] - 2, -32 - d, D.bedShelf.top - D.bedShelf.thick);
      b.box(M.black, left ? ax0 : D.carrierX - 3, ax1, pk[0] + 2, pk[1] - 2, -32 - d, -14 - d);
      b.cyl(M.silver, 7, X, Y + rd, -38 - d, -8 - d, 16);
      for (const h of [-36, -10]) b.cyl(M.screw, 7.6, X, Y + rd, h - d - 0.6, h - d + 0.6, 16); // its grooves
      b.box(M.bodyDark, X - 10, X + 10, Y - 10, Y + 10, -40 - d, -14 - d);
      b.place(new THREE.CircleGeometry(6, 3).rotateZ(Math.PI / 2), M.warn, (ax0 + ax1) / 2, -23, -(pk[0] + 1.8));
    }
    b.into(this.bed);
    // the sheet: its rectangle, the handle on the front edge (-Y) with a
    // small hole in each corner, the guide on the back edge (+Y); 45-degree
    // ends on both (DIM; top-down photo). On the AD5X the same two holes
    // take a clip-on plastic handle for lifting the sheet off after a print
    const e = D.sheetEdge, H = D.handle, G = D.guide;
    const x0 = sx0 - e, x1 = sx1 + e, y0 = sy0 - e, y1 = sy1 + e;
    const pts: [number, number][] = [
      [x0, y0], [H.x[0], y0], [H.x[0] + H.out, y0 - H.out], [H.x[1] - H.out, y0 - H.out], [H.x[1], y0],
      [x1, y0], [x1, y1], [G.x[1], y1], [G.x[1] - G.out, y1 + G.out], [G.x[0] + G.out, y1 + G.out], [G.x[0], y1], [x0, y1],
    ];
    const sh = new THREE.Shape();
    sh.moveTo(pts[0][0], pts[0][1]);
    for (const [px, py] of pts.slice(1)) sh.lineTo(px, py);
    sh.closePath();
    for (const hx of [H.x[0] + H.out + 3.5, H.x[1] - H.out - 3.5]) {
      const hole = new THREE.Path();
      hole.absarc(hx, y0 - H.out + 3.5, 1.2, 0, Math.PI * 2, false);
      sh.holes.push(hole);
    }
    const sg = new THREE.ExtrudeGeometry(sh, { depth: 1.5, bevelEnabled: false }).rotateX(-Math.PI / 2);
    const surf = new THREE.Mesh(sg, this.bedHeat);
    surf.position.y = -1.5;
    this.bed.add(surf);
  }

  // The Z columns: a dark channel, the lead screw (threaded), the smooth
  // rod beside it, a top block and a bottom bearing plate
  private buildZ(): void {
    const { BASE, M } = this;
    const b = new Batch();
    for (const col of this.zCols) {
      const [X, Y, rd] = col;
      // the left ones' top blocks flush with the left shelf's top; the
      // dock-side one right under the nozzle shelf below the docks, just
      // room for the ooze clips' lips (the owner, photo): its top block 1 mm
      // under them (14 mm under the docked nozzles, buildDocks)
      const top = X < 0 ? this.nozzleY + D.shelfTop - 16 : this.nozzleY - D.drop - 15 - 16;
      const z0 = X < 0 ? BASE : 12; // the dock-side one from the well's floor
      const len = top - z0 - 6;
      const thread = new THREE.TubeGeometry(new Helix(4, len, 2), Math.round(len / 2) * 10, 0.9, 4, false);
      const [p0, p1] = this.pocketOf(col);
      const out = X < 0 ? -1 : 1; // the channel's back faces the wall
      b.box(M.black, X + out * 12, X + out * 16, p0 + 2, p1 - 2, z0, top);
      for (const s of [p0 + 4, p1 - 2]) b.box(M.black, X + out * 2, X + out * 16, s - 2, s, z0, top);
      b.cyl(M.screw, 3.4, X, Y, z0 + 6, top, 12);
      b.place(thread, M.screw, X, z0 + 6, -Y);
      b.cyl(M.rail, 4, X, Y + rd, z0, top, 16);
      b.box(M.shell, X - 16, X + 16, p0, p1, top, top + 16);
      b.cyl(M.silver, 11, X, Y, z0 + 2, z0 + 6, 20);
      b.cyl(M.hole, 7, X, Y + rd, z0 + 1.5, z0 + 2.5, 16);
    }
    b.into(this.root);
    // the cable chain to the bed, beside the dock-side column (photos)
    this.chain = new THREE.InstancedMesh(new THREE.BoxGeometry(14, 8, 18), M.black, 40);
    this.chainAt.x = this.BAY + 4; // in the column's pocket
    this.chainAt.y = this.zCols[2][1] - 55;
    // its fixed end, just under the column's top block (buildZ)
    this.chainAt.h0 = this.nozzleY - D.drop - 15 - 16 - 8;
    this.root.add(this.chain);
  }

  // The chain: fixed at the top of the column's pocket, hanging down to a
  // loop and back up to the bed (the owner, 12-22; it was drawn the other
  // way up)
  private updateChain(bedTop: number): void {
    const { x, y, h0, r, len, pitch } = this.chainAt;
    const h1 = bedTop - 30; // its moving end, on the bed's arm
    const loop = (h0 + h1 + Math.PI * r - len) / 2; // the loop's center
    const down = h0 - loop;
    const m = new THREE.Matrix4();
    const q = new THREE.Quaternion();
    const axis = new THREE.Vector3(0, 0, 1);
    const one = new THREE.Vector3(1, 1, 1);
    const hidden = new THREE.Matrix4().makeScale(0, 0, 0);
    for (let i = 0; i < this.chain.count; i++) {
      const s = i * pitch;
      if (s > len) {
        this.chain.setMatrixAt(i, hidden);
        continue;
      }
      let px: number, ph: number, a: number;
      if (s < down) [px, ph, a] = [x, h0 - s, 0];
      else if (s < down + Math.PI * r) {
        const t = (s - down) / r;
        [px, ph, a] = [x - r + r * Math.cos(t), loop - r * Math.sin(t), -t];
      } else [px, ph, a] = [x - 2 * r, loop + (s - down - Math.PI * r), Math.PI];
      q.setFromAxisAngle(axis, a);
      m.compose(new THREE.Vector3(px, ph, -y), q, one);
      this.chain.setMatrixAt(i, m);
    }
    this.chain.instanceMatrix.needsUpdate = true;
  }

  private buildGantry(): void {
    const { X0, WALL, railY, M, xm, xi, yl, yr, hA, hB } = this;
    const b = new Batch();
    // smooth rods along X at the front and back; the beam's end blocks ride them
    for (const Y of [this.Yf + ROD_IN[0], this.Yb - ROD_IN[1]]) {
      b.cylX(M.rail, 5, X0 + 8, WALL - 4, Y, railY + 8, 18);
      for (const X of [X0 + 8, WALL - 4]) b.box(M.black, X - 6, X + 6, Y - 8, Y + 8, railY - 2, railY + 18);
    }
    // XY motors at the right corners, their bodies hidden above the top
    // plate behind the shrouds, the shafts down through it to the pulleys;
    // stacked idlers at the left ones
    const mh = this.nozzleY - D.drop + 88 + 3; // the top plate's top (buildDocks)
    // (each motor's pulley between its belt's two runs, the motor flush
    // with the glass inside the case)
    for (const Y0 of [yl, yr]) {
      const Y = Y0 + (Y0 === yl ? 1 : -1) * (BELT_INNER - BELT_OUT) / 2;
      b.box(M.black, xm - 21, xm + 21, Y - 21, Y + 21, mh, mh + 40);
      b.box(M.bodyDark, xm - 22, xm + 22, Y - 22, Y + 22, mh + 40, mh + 44);
      b.cyl(M.silver, 2.5, xm, Y, Math.min(hA, hB) - 6, mh, 10); // the shaft
      const Yi = Y0 === yl ? this.ylI : this.yrI; // the idlers on the inner runs
      b.box(M.alu, xi - 12, xi + 12, Yi - 12, Yi + 12, hA + 7, hA + 10); // the bracket
      b.box(M.alu, xi - 12, xi + 12, Yi - 12, Yi + 12, hB - 10, hB - 7);
      b.cyl(M.silver, 2.5, xi, Yi, hB - 10, hA + 10, 10);
      for (const h of [hA, hB]) {
        b.cyl(M.silver, 6, xi, Yi, h - 5, h + 5, 18);
        for (const f of [-5.5, 5.5]) b.cyl(M.silver, 8, xi, Yi, h + f - 0.5, h + f + 0.5, 18);
      }
    }
    b.into(this.root);
    for (const [Y, h] of [[yr, hA], [yl, hB]] as const) {
      const pulley = new THREE.Group();
      pulley.add(new THREE.Mesh(new THREE.CylinderGeometry(7, 7, 10, 20), M.silver));
      for (const f of [-5.5, 5.5]) {
        const fl = new THREE.Mesh(new THREE.CylinderGeometry(9, 9, 1, 20), M.silver);
        fl.position.y = f;
        pulley.add(fl);
      }
      const mark = new THREE.Mesh(new THREE.BoxGeometry(2, 11, 4), mat(C.accent, { emissive: new THREE.Color(C.accent), emissiveIntensity: 0.6 }));
      mark.position.z = 6;
      pulley.add(mark);
      pulley.position.set(xm, h, -(Y + ((Y === yl ? 1 : -1) * (BELT_INNER - BELT_OUT)) / 2));
      this.root.add(pulley);
      this.pulleys.push(pulley);
    }
    // the beam (moves in X): a black extrusion along Y, its top edges
    // beveled, slots in its sides; under it a rectangular steel linear rail
    // bolted on, a groove along each side, that the toolhead hangs on (the
    // user); end blocks on the rods, idlers at each end for the belts
    const bb = new Batch();
    {
      const y0 = yl - 8, y1 = yr + 8, c = 5;
      const prof = (pts: number[][]): THREE.Shape => new THREE.Shape(pts.map(([px, ph]) => new THREE.Vector2(px, railY + ph)));
      const along = (sh: THREE.Shape, m: THREE.Material): void =>
        bb.add(new THREE.ExtrudeGeometry(sh, { depth: y1 - y0, bevelEnabled: false }).translate(0, 0, -y1), m);
      const e = BEAM_W / 2;
      along(prof([[-e, -4], [e, -4], [e, 14 - c], [e - c, 14], [-e + c, 14], [-e, 14 - c]]), M.beam);
      // the rail, 14 wide and 8 tall, a 1.5 x 2 groove along each side
      along(prof([[-7, -12], [7, -12], [7, -9.5], [5.5, -9.5], [5.5, -7.5], [7, -7.5], [7, -4], [-7, -4], [-7, -7.5], [-5.5, -7.5], [-5.5, -9.5], [-7, -9.5]]), M.silver);
      for (let Y = y0 + 15; Y < y1 - 5; Y += 30) bb.cyl(M.hole, 2.6, 0, Y, railY - 12.15, railY - 11.9, 12); // its bolts' counterbores
    }
    bb.box(M.hole, BEAM_W / 2, BEAM_W / 2 + 0.5, yl, yr, railY - 2, railY + 4);
    bb.box(M.hole, -BEAM_W / 2 - 0.5, -BEAM_W / 2, yl, yr, railY - 2, railY + 4);
    for (const Y of [this.Yf + ROD_IN[0], this.Yb - ROD_IN[1]]) {
      bb.box(M.black, -16, 16, Y - 8, Y + 8, railY - 4, railY + 20);
      bb.cylX(M.silver, 6.5, -14, 14, Y, railY + 8, 16); // its bushing around the rod
    }
    // the end pulleys, offset: the outer run's (the upper belt at the
    // back, the lower at the front) nearer the glass than the inner run's
    // (photos from underneath, BEAM_PULLEY_IN)
    for (const [Y, h] of [
      [this.Yb - BEAM_PULLEY_IN[0], hA], [this.Yb - BEAM_PULLEY_IN[1], hB],
      [this.Yf + BEAM_PULLEY_IN[0], hB], [this.Yf + BEAM_PULLEY_IN[1], hA],
    ] as const) {
      const px = h === hA ? BELT_DX.A : BELT_DX.B;
      bb.cyl(M.silver, 2, px, Y, h - 7, railY - 12, 10);
      bb.cyl(M.silver, 9, px, Y, h - 5, h + 5, 18);
      for (const f of [-5.5, 5.5]) bb.cyl(M.silver, 11, px, Y, h + f - 0.5, h + f + 0.5, 20);
    }
    bb.into(this.beam);
    // belts: textured boxes positioned every frame
    const teeth = toothTexture();
    const geom = new THREE.BoxGeometry(1, 1, 1);
    for (let i = 0; i < 12; i++) {
      const map = teeth.clone();
      map.needsUpdate = true;
      const m = new THREE.Mesh(geom, mat(C.belt, { roughness: 0.85, metalness: 0, map }));
      this.belts.push(m);
      this.root.add(m);
    }
  }

  // The dock wall (+X): one molded plate with a U pocket per dock, two pins
  // and a magnet in each, a hook above and the dock switch's flag below;
  // no dividers between the pockets (the owner); the steps past T0 and T3;
  // the nozzle shelf under the docks with an ooze clip per dock (photos)
  private buildDocks(): void {
    const { WALL, X1, Yf, Yb, M } = this;
    const b = new Batch();
    const dh = this.nozzleY - D.drop; // docked nozzles: at the carriage's height
    const h0 = dh - 30;
    const h1 = dh + 130;
    const y0 = DOCKS[0][1];
    const y3 = DOCKS[DOCKS.length - 1][1];
    const frontEdge = y0 - D.toolWidth / 2 - D.stepGap;
    const backEdge = y3 + D.toolWidth / 2 + D.lever + D.backStepGap;
    b.box(M.wall, WALL, X1, Yf, Yb, h0, h1);
    // each end step, two pieces (photos with a ruler, 12-19): a textured
    // lower piece, the bay's face carried on up from the nozzle shelf to a
    // seam about 55 mm over it (tape on the step's tip, 12-21; 58 read
    // from the 12-19 photos), from the end wall to the step's rounded
    // edge; on it a smooth upper block up to the top plate, only about 35 mm
    // wide beside the dock (toward the end wall the corner stays open for
    // the gantry rod's end and its pulley). Both follow the plate's outline
    // (tip rounded, fillet at the wall). The sim's collision boxes have no
    // height, so this is drawing only
    const sf = this.BASE + 2 + 300 - 3; // the nozzle shelf's underside (below)
    const seam = sf + 3 + 55;
    const upperW = 35;
    // the dark top plate over the wall and the steps: an L at each end of
    // the row, its corners rounded (photos of the tool change corners)
    const top = mat(0x2a2d32, { roughness: 0.7, metalness: 0.1 });
    const r = 5.5; // the tip's corner (top-down photo: R 5.5)
    // level with the docked tools' tops and the carriage's fork: the empty
    // carriage's fork meets the step's tip there (collision photos)
    const ph = dh + 88;
    b.box(top, WALL, X1, Yf, Yb, ph, ph + 3);
    for (const [ya, yb, yc] of [[Yf, frontEdge, frontEdge - r], [backEdge, Yb, backEdge + r]]) {
      b.box(top, D.stepX + r, WALL, ya, yb, ph, ph + 3);
      b.box(top, D.stepX, D.stepX + r, Math.min(ya, yb) + (yc > ya ? r : 0), Math.max(ya, yb) - (yc < yb ? r : 0), ph, ph + 3);
      b.cyl(top, r, D.stepX + r, yc, ph, ph + 3, 20);
      // the concave fillet where the step meets the run along the wall: an
      // r x r square less a quarter circle, in the empty inside corner
      const fy = yc > ya ? yb : ya, sy = yc > ya ? 1 : -1, fr = 8.5;
      const sh = new THREE.Shape();
      sh.moveTo(0, 0); sh.lineTo(-fr, 0);
      sh.absarc(-fr, sy * fr, fr, sy > 0 ? -Math.PI / 2 : Math.PI / 2, 0, sy < 0);
      sh.lineTo(0, 0);
      const fg = new THREE.ExtrudeGeometry(sh, { depth: 3, bevelEnabled: false }).rotateX(-Math.PI / 2);
      const fillet = new THREE.Mesh(fg, top);
      fillet.position.set(WALL, ph, -fy);
      this.root.add(fillet);
    }
    // the steps under it follow its outline (the owner): the dock-side tip
    // corner rounded, the concave fillet where the step meets the plate's
    // run along the wall; the plate flush with the wall's face (the owner:
    // no gap there). Shapes in sim X/Y, extruded up
    const arc = (sh: THREE.Shape, cx: number, cy: number, rr: number, a0: number, a1: number): void => {
      for (let i = 1; i <= 12; i++) {
        const a = a0 + ((a1 - a0) * i) / 12;
        sh.lineTo(cx + rr * Math.cos(a), cy + rr * Math.sin(a));
      }
    };
    for (const [ye, yi, sy] of [[Yf, frontEdge, 1], [Yb, backEdge, -1]]) {
      const fr = 8.5, xr = WALL; // the fillet (R 8.5)
      // the third piece, the shroud over the plate up to the frame's top,
      // the gantry's motor inside it (the owner; the top-down photos: the
      // step's top flush with the frame's top band)
      for (const [yo, h0, h1] of [[ye, sf, seam], [yi - sy * upperW, seam, ph], [ye, ph + 3, this.LOW]]) {
        const sh = new THREE.Shape();
        sh.moveTo(D.stepX, yo);
        sh.lineTo(D.stepX, yi - sy * r);
        arc(sh, D.stepX + r, yi - sy * r, r, Math.PI, sy > 0 ? Math.PI / 2 : (3 * Math.PI) / 2); // the tip
        sh.lineTo(xr - fr, yi);
        arc(sh, xr - fr, yi + sy * fr, fr, sy > 0 ? -Math.PI / 2 : Math.PI / 2, 0); // the fillet
        sh.lineTo(WALL, yo);
        sh.closePath();
        const g = new THREE.ExtrudeGeometry(sh, { depth: h1 - h0, bevelEnabled: false, curveSegments: 1 }).rotateX(-Math.PI / 2);
        const step = new THREE.Mesh(g, M.wall);
        step.position.y = h0;
        this.root.add(step);
      }
      b.box(M.black, D.stepX - 0.2, D.stepX + 0.2, Math.min(ye, yi - sy * r), Math.max(ye, yi - sy * r), seam - 0.3, seam + 0.3); // the seam
    }
    // a round hole near the plate's door end (photo)
    // a round hole, 8.5 mm across, in the frame's top near each end, about
    // 24 mm from the right side's outside and 10 from the front's (top-down
    // photos with a ruler)
    for (const y of [this.OYf + 10, this.OYb - 10]) b.cyl(M.hole, 4.25, X1 + 4 - 24, y, this.LOW, this.LOW + 0.3, 20);
    DOCKS.forEach(([dx, dy]) => {
      const wx = dx + TOOL_FRONT; // this dock's tool's back
      // the dock's face (photos with a ruler, 12-19): two pins at different
      // heights, the +Y one higher, around a small flush black disc about
      // 60 mm over the shelf, the dock's tool-present sensor (the owner; no
      // switch as far as the owner can tell); under it a round hole about 22 mm across, the cutout the
      // docked tool's nozzle fan draws its air through (the owner), on a
      // darker panel down to the shelf. Heights do not enter the collision
      // check (X/Y outlines only)
      for (const s of [-1, 1]) {
        const ph2 = dh + DOCK_PIN_H[s > 0 ? 1 : 0];
        const pl = DOCK_PIN_L[s > 0 ? 1 : 0];
        b.cylX(M.silver, 3, wx - pl, wx, dy + s * D.pinV, ph2, 14);
        b.ball(M.silver, 3, wx - pl, dy + s * D.pinV, ph2);
      }
      b.cylX(M.magnet, 6, wx - 0.8, wx, dy, dh + DOCK_SENSOR_H, 18);
      b.box(M.bodyDark, wx - 0.5, wx, dy - 17, dy + 17, dh - 5, dh + 46);
      b.cylX(M.hole, 11, wx - 0.9, wx - 0.4, dy, dh + DOCK_FAN_H, 28);
      b.box(M.black, wx - 10, wx, dy - 4, dy + 4, dh + 100, dh + 106);
      b.box(M.black, wx - 10, wx - 6, dy - 4, dy + 4, dh + 92, dh + 106);
    });
    // the nozzle shelf under the docks: a thin dark plate, each docked
    // nozzle resting on an ooze clip that wraps its front edge, a few round
    // washers along it; the dock-side Z column's top block right under the
    // clips (the owner, photo)
    const sx0 = this.BAY; // from the bay's face back to the wall
    const shelfM = mat(0x34373c, { roughness: 0.55, metalness: 0.4 });
    // its top 300 mm above the chamber floor (photo, ruler standing on the
    // floor); the rubber clip under each docked nozzle about 5 mm thick
    const st = this.BASE + 2 + 300;
    b.box(shelfM, sx0, WALL, frontEdge, backEdge, st - 3, st);
    for (const [dx, dy] of DOCKS) {
      // the clip: a rounded black tab about 12 mm wide under the nozzle,
      // hanging just in front of the bay's face (photos)
      const tab = new THREE.Shape();
      const [c0, c1, e0, e1, cr] = [this.BAY - 6, dx + 5, dy - 6, dy + 6, 3];
      tab.moveTo(c0, e0 + cr); tab.lineTo(c0, e1 - cr); tab.quadraticCurveTo(c0, e1, c0 + cr, e1);
      tab.lineTo(c1, e1); tab.lineTo(c1, e0); tab.lineTo(c0 + cr, e0); tab.quadraticCurveTo(c0, e0, c0, e0 + cr);
      b.add(new THREE.ExtrudeGeometry(tab, { depth: dh - st, bevelEnabled: false, curveSegments: 4 }).rotateX(-Math.PI / 2).translate(0, st, 0), M.black);
      b.box(M.black, c0, c0 + 1.5, e0 + 1, e1 - 1, st - 8, st); // its lip down the shelf's edge
    }
    for (let i = 0; i < DOCKS.length - 1; i++) {
      const ym = (DOCKS[i][1] + DOCKS[i + 1][1]) / 2;
      for (const o of [-6, 6]) b.cyl(M.black, 3, sx0 + 8, ym + o, st, st + 0.6, 12);
    }
    b.into(this.root);
  }

  // A tool, origin at its nozzle tip, +X toward its dock: the gray body;
  // on its -X face the coupling plate (three pin pairs around the drive
  // socket) the carriage locks to; on its +X back two holes for the dock's
  // pins and a magnet; the latch lever on its +Y side; the hot end below,
  // the filament coupler on top, a cyan light
  private makeTool(tip: THREE.Material): { tool: THREE.Group; top: THREE.Vector3 } {
    const { M } = this;
    const tool = new THREE.Group();
    const b = new Batch();
    const u0 = D.plateU;
    const u1 = TOOL_FRONT;
    const w = D.toolWidth / 2;
    const p = D.drop; // the coupling's heights are from the pin; here from the nozzle
    // the shell in plan (the owner's end-on photo from below, 12-20): both
    // back (dock-side) corners relieved alike, a convex taper about 11% of
    // the width across the back face by 30% of the depth along the side
    // (not a 45° chamfer), the coupling-side corners R ~1.2. Only the shape
    // is from the photo: its scale reads about 46 x 36 mm, which the
    // collision fit (toolWidth 36, toolDepth; c5docks.js) contradicts, so it
    // is drawn in the collision envelope until a ruler settles it
    const outline = (i: number): THREE.Shape => {
      const a = u0 + 1.5 + i, z = u1 - i, hw = w - i;
      const bv = 0.108 * 2 * w, bu = 0.3 * (u1 - u0 - 1.5), r = 1.2;
      const sh = new THREE.Shape();
      sh.moveTo(a + r, -hw);
      sh.lineTo(z - bu, -hw);
      for (let k = 1; k <= 10; k++) {
        const t = (Math.PI / 2) * (1 - k / 10);
        sh.lineTo(z - bu + bu * Math.cos(t), -(hw - bv) - bv * Math.sin(t));
      }
      for (let k = 0; k <= 10; k++) {
        const t = (Math.PI / 2) * (k / 10);
        sh.lineTo(z - bu + bu * Math.cos(t), hw - bv + bv * Math.sin(t));
      }
      sh.lineTo(a + r, hw);
      sh.quadraticCurveTo(a, hw, a, hw - r);
      sh.lineTo(a, -hw + r);
      sh.quadraticCurveTo(a, -hw, a + r, -hw);
      return sh;
    };
    const rise = (sh: THREE.Shape, h0: number, h1: number): void => {
      b.add(new THREE.ExtrudeGeometry(sh, { depth: h1 - h0, bevelEnabled: false, curveSegments: 4 }).rotateX(-Math.PI / 2).translate(0, h0, 0), M.shell);
    };
    rise(outline(0), 14, 84);
    rise(outline(3.5), 84, 88);
    // the coupling plate: a cross of aluminum, the socket's ring, pin pairs
    b.box(M.alu, u0, u0 + 1.5, -6, 6, 20 + p, 82);
    b.box(M.alu, u0, u0 + 1.5, -w + 2, w - 2, 44 + p, 58 + p);
    b.place(new THREE.TorusGeometry(8, 2.2, 8, 20).rotateY(Math.PI / 2), M.alu, u0 - 1, 50 + p, 0);
    b.cylX(M.hole, 5.5, u0 - 0.6, u0 + 0.2, 0, 50 + p, 6); // the drive socket (Torx)
    for (const [v, h] of [[-12, 70], [12, 70], [0, 28]]) {
      // two pins either side of the ball's seat, radial from the socket
      const a = Math.atan2(h - 50, v);
      for (const s of [-2.6, 2.6]) {
        const ov = -Math.sin(a) * s;
        const oh = Math.cos(a) * s;
        const g = new THREE.CylinderGeometry(1.2, 1.2, 9, 8).rotateZ(-Math.PI / 2 + a); // along (v, h) in the plate's plane
        b.place(g.rotateY(Math.PI / 2), M.silver, u0 - 1.3, h + p + oh, -(v + ov));
      }
    }
    // its back: the pins' holes and the magnet
    for (const s of [-1, 1]) b.cylX(M.hole, 3.4, u1 - 0.4, u1 + 0.2, s * D.pinV, DOCK_PIN_H[s > 0 ? 1 : 0], 12); // the pins' holes, at their heights (buildDocks)
    b.cylX(M.magnet, 5, u1 - 0.3, u1 + 0.3, 0, DOCK_SENSOR_H, 16);
    // the nozzle fan's intake on its back, in line with the dock's cutout
    // (buildDocks; the owner): a round grille
    b.cylX(M.hole, 10, u1 - 0.3, u1 + 0.3, 0, DOCK_FAN_H, 24);
    b.cylX(M.black, 3, u1 - 0.2, u1 + 0.4, 0, DOCK_FAN_H, 12);
    for (const a of [0, Math.PI / 2]) b.place(new THREE.BoxGeometry(0.6, 20, 1.2).rotateX(a), M.black, u1 + 0.1, DOCK_FAN_H, 0);
    // a column of five slanted louvres
    // on one side, just behind the coupling plate, 30-50 mm over the nozzle
    // (photos); the same side on every tool, -Y here (which side is a
    // guess: the latch lever is on +Y)
    b.box(M.hole, u0 + 3, u0 + 12, -w - 0.2, -w + 0.4, 30, 50);
    for (let i = 0; i < 5; i++) b.place(new THREE.BoxGeometry(9, 0.9, 1.6).rotateX(0.6), M.shell, u0 + 7.5, 32 + i * 4, w + 0.3);
    // the latch lever on +Y
    b.box(M.black, u0 + 8, u1 - 6, w, w + D.lever, 40, 72);
    b.box(M.black, u0 + 8, u0 + 14, w, w + D.lever + 2, 66, 72);
    // the hot end: heat break, heater block and cartridge, nozzle (cone below)
    b.cyl(M.silver, 3, 0, 0, 10, 14, 10);
    b.box(M.silver, -8, 8, -8, 8, 3, 10);
    b.cyl(M.bodyDark, 3, 6, 0, 4, 9, 8);
    // on its top near its dock-side edge the bundle's fittings (the owner's
    // photo with the lid on): the cords' metal boot, the tube's blue
    // push-fit clip beside it
    b.box(M.silver, BOOT_U - 5, BOOT_U + 5, CORD_V - 7, CORD_V + 7, 88, 99 + BOOT_H - 8);
    b.cyl(M.silver, 6, BOOT_U, CORD_V, 99 + BOOT_H - 8, 99 + BOOT_H, 6);
    b.cyl(this.clipM, 4.5, BOOT_U, PTFE_V, 88, PTFE_TOP, 12);
    b.box(M.led, u1 - 4, u1 + 0.3, -w + 6, -w + 12, 78, 82);
    b.into(tool);
    const cone = new THREE.Mesh(new THREE.ConeGeometry(3.5, 4, 14), tip);
    cone.rotation.x = Math.PI;
    cone.position.y = 1.5;
    tool.add(cone);
    return { tool, top: new THREE.Vector3(0, 99, 0) };
  }

  // The carriage, origin at the nozzle's tip, +X toward the docks (the
  // owner's video, photos and ruler photos, 12-20): a gray body hanging
  // under the beam's rail, the beam crossing it near its front, a dark top
  // cap on the plate's side of the beam; the coupling plate on its +X face
  // (three steel balls, the extruder's drive socket in a recess, holes);
  // under it a lighter gray chin whose front is the fork, two prongs either
  // side of a slot with a tab and pin at its end, three part cooling
  // outlets under each prong; the blower's round intake under its back; the
  // extruder's fan grille on its back face, a vent strip along the top's
  // back edge; the belts' clamps on its sides; the cable's boot on top
  // behind the beam. Its body's size is the collision model's (c5docks.js);
  // the brand logo on its sides is left off
  // The carriage body's half width at X u from the nozzle: the plate's
  // width at the plate, widening to bodyWidth at its back (c5docks.js)
  private halfWidthAt(u: number): number {
    // rectangular behind the plate (the owner: not tapered)
    return u > D.plateU - 6 ? D.carriageWidth / 2 : D.bodyWidth / 2;
  }

  private makeCarriage(): { carriage: THREE.Group; rotor: THREE.Group } {
    const { M } = this;
    const carriage = new THREE.Group();
    const b = new Batch();
    const u0 = D.plateU;
    const beamH = this.railY - this.nozzleY;
    const top = beamH - 12; // the body's top: the rail's underside (photo: it hangs under it)
    const bot = top - CARRIAGE.backH; // its back face's bottom
    const back = u0 - D.carriageDepth; // -74 (c5docks.js)
    const bw = D.bodyWidth / 2; // 30 (c5docks.js)
    const be = this.BEAM_DX - BEAM_W / 2, bf = this.BEAM_DX + BEAM_W / 2; // the beam's back and front edges
    const chinM = mat(0x8a8f97, { roughness: 0.7 });
    const capM = mat(0x2b2d31, { roughness: 0.85, metalness: 0.1 }); // crinkle finish
    // a footprint in (u, v), extruded up from h0 to h1
    const arc = (sh: THREE.Shape | THREE.Path, cu: number, cv: number, r: number, a0: number, a1: number): void => {
      for (let i = 1; i <= 8; i++) {
        const a = a0 + ((a1 - a0) * i) / 8;
        sh.lineTo(cu + r * Math.cos(a), cv + r * Math.sin(a));
      }
    };
    const up = (sh: THREE.Shape, m: THREE.Material, h0: number, h1: number): void => {
      b.add(new THREE.ExtrudeGeometry(sh, { depth: h1 - h0, bevelEnabled: false, curveSegments: 1 }).rotateX(-Math.PI / 2).translate(0, h0, 0), m);
    };
    // the fork's outline: root at the plate, flaring out toward it
    // (ruler photos: 62 wide at the root, about 51 at the tips, the -v
    // prong the wider), the slot 20.5 wide, its end a shallow arc
    const [r0, r1] = CARRIAGE.forkRoot, [t0, t1] = CARRIAGE.forkTip;
    const tip = u0 + D.forkLength, sw = CARRIAGE.slot / 2, se = CARRIAGE.slotEnd;
    // the plate: as wide as the fork's root; balls, the drive socket in its
    // ring, a ring of holes
    b.box(M.alu, u0 - 6, u0, r0 + 1, r1 - 1, 10, 88);
    for (const [v, h] of [[-17.5, 70], [17.5, 70], [0, 28]]) b.ball(M.silver, 3.2, u0 + 0.5, v, h);
    b.cylX(M.silver, 5, u0 - 1, u0 + 3, 0, 50, 6); // Torx bit
    b.cylX(M.alu, 9, u0 - 2, u0 + 0.5, 0, 50, 20);
    b.cylX(M.bodyDark, 15.5, u0 - 0.4, u0 + 0.1, 0, 50, 32); // the recess, about 31 across
    for (const v of [-24, 24]) for (const h of [16, 50, 84]) b.cylX(M.hole, 2.2, u0 - 0.3, u0 + 0.2, v, h, 10);
    {
      const sh = new THREE.Shape();
      sh.moveTo(u0 - 12, r0);
      sh.lineTo(u0, r0);
      sh.lineTo(tip - 3, t0); arc(sh, tip - 3, t0 + 3, 3, -Math.PI / 2, 0);
      sh.lineTo(tip, -sw - 2); arc(sh, tip - 2, -sw - 2, 2, 0, Math.PI / 2);
      sh.lineTo(se + 4.5, -sw);
      // the slot's end: R 4.5 into the walls, a shallow arc between (it
      // sags 2.5 mm)
      arc(sh, se + 4.5, -sw + 4.5, 4.5, -Math.PI / 2, -Math.PI);
      for (let k = 1; k <= 8; k++) {
        const f = k / 8, g = 1 - f;
        sh.lineTo(g * g * se + 2 * g * f * (se - 5) + f * f * se, g * g * (-sw + 4.5) + f * f * (sw - 4.5));
      }
      arc(sh, se + 4.5, sw - 4.5, 4.5, Math.PI, Math.PI / 2);
      sh.lineTo(tip - 2, sw); arc(sh, tip - 2, sw + 2, 2, -Math.PI / 2, 0);
      sh.lineTo(tip, t1 - 3); arc(sh, tip - 3, t1 - 3, 3, 0, Math.PI / 2);
      sh.lineTo(u0, r1);
      sh.lineTo(u0 - 12, r1);
      sh.lineTo(u0 - 12, r0);
      up(sh, chinM, 4, 10);
    }
    // under the prongs: three part cooling outlets each
    for (const [s, edge] of [[-1, -t0], [1, t1]] as [number, number][]) for (let i = 0; i < 3; i++) {
      const a = tip - 22 + i * 6.5;
      b.box(M.hole, a, a + 5, s * (sw + 1.5), s * (edge - 2), 3.8, 4.05);
    }
    // the tab at the slot's end and its pin, pointing into the slot (ruler
    // photos); the probe pin hanging in the slot
    b.box(M.bodyDark, se - 4, se + 1, -3.5, 3.5, 6, 10);
    b.cylX(M.silver, 1.95, se, se + 5, 0, 8, 10);
    b.cyl(M.silver, 1.5, D.pin[0], D.pin[1], 0.6, 10, 10); // the probe pin
    b.ball(M.silver, 1.5, D.pin[0], D.pin[1], 0.6);
    // behind the plate down to the chin
    b.box(M.shell, u0 - 12, u0 - 6, -bw, bw, 10, top);
    // the body: a rectangular block hanging under the rail from its top to
    // 78.6 mm down at its back face (ruler photos), 60 wide, its back
    // corners R 4; the extruder's motor inside
    {
      const sh = new THREE.Shape();
      sh.moveTo(u0 - 6, -bw);
      sh.lineTo(u0 - 6, bw);
      sh.lineTo(back + 4, bw); arc(sh, back + 4, bw - 4, 4, Math.PI / 2, Math.PI);
      sh.lineTo(back, -bw + 4); arc(sh, back + 4, -bw + 4, 4, Math.PI, 1.5 * Math.PI);
      sh.lineTo(u0 - 6, -bw);
      up(sh, M.shell, bot + CARRIAGE.coverH, top);
      // the lower cover, a separate part, its bottom corners curving in
      // about 6.5 mm (photo of the back face)
      for (const [h0, h1, inset] of [[bot + 10, bot + CARRIAGE.coverH, 0], [bot + 4, bot + 10, 2.2], [bot, bot + 4, 6.5]]) {
        const c = new THREE.Shape();
        const w = bw - inset;
        c.moveTo(u0 - 12, -w);
        c.lineTo(u0 - 12, w);
        c.lineTo(back + 4, w); arc(c, back + 4, w - 4, 4, Math.PI / 2, Math.PI);
        c.lineTo(back, -w + 4); arc(c, back + 4, -w + 4, 4, Math.PI, 1.5 * Math.PI);
        c.lineTo(u0 - 12, -w);
        up(c, M.shell, h0, h1);
      }
      b.box(M.bodyDark, back - 0.3, u0 - 12, -bw - 0.3, bw + 0.3, bot + CARRIAGE.coverH - 0.6, bot + CARRIAGE.coverH); // the parting seam
    }
    // the top: seams at v ±21.5, a recessed screw, a pocket against the
    // beam's back edge with a silver bar in it, the vent strip along the
    // back edge (ruler photos)
    for (const s of [-1, 1]) b.box(M.bodyDark, back + 2, be - 1, s * 21.5 - 0.3, s * 21.5 + 0.3, top - 0.2, top + 0.2);
    b.cyl(M.hole, 3, -51, 0, top - 2, top + 0.1, 12);
    b.cyl(M.silver, 1.6, -51, 0, top - 2.5, top - 1.5, 8);
    b.box(M.hole, be - 4, be, -18.5, 9.4, top - 3, top + 0.1);
    b.box(M.silver, be - 3, be - 1, -16, 7, top - 2.5, top - 1);
    for (let v = -15; v < 15; v += 2.6) b.box(M.hole, back - 0.3, back + 6, v, v + 1.2, top - 0.2, top + 0.1);
    for (let v = -15; v < 15; v += 2.6) b.box(M.hole, back - 0.3, back + 0.2, v, v + 1.2, top - 4, top);
    // the top cap: a crinkle-finish plate on the plate's side of the beam,
    // 62 along it, 6.6 out past its front edge and on under it; an inset
    // panel, two clips (ruler photos)
    b.box(capM, be + 2, bf + 6.6, -31, 31, top - 4, top);
    b.box(M.black, bf + 0.5, bf + 5, -23, 23, top - 0.2, top + 0.15);
    for (const s of [-1, 1]) b.box(M.black, bf - 1, bf + 1.5, s * 14.5 - 3.6, s * 14.5 + 3.6, top - 2, top + 1);
    // the toolhead cable's boot behind the beam: a flange, a collar, a
    // rigid boot, a ribbed relief, straight up (CBOOT; the cable:
    // carriageCable)
    {
      const [cu, cv] = CBOOT;
      b.box(M.black, cu - 6, cu + 6, cv - 12.5, cv + 12.5, top, top + 4);
      for (const s of [-1, 1]) b.cyl(M.silver, 1.8, cu, cv + s * 9.45, top + 4, top + 5, 8);
      b.cyl(M.silver, 7, cu, cv, top + 4, top + 8, 14);
      b.cyl(M.black, 6, cu, cv, top + 8, top + CBOOT_H[0], 12);
      for (let h = top + CBOOT_H[0]; h < top + CBOOT_H[0] + CBOOT_H[1]; h += 3.5)
        b.place(new THREE.TorusGeometry(5, 1.2, 6, 14).rotateX(Math.PI / 2), M.silver, cu, h, -cv); // metal (photo)
      b.cyl(M.silver, 4.5, cu, cv, top + CBOOT_H[0], top + CBOOT_H[0] + CBOOT_H[1], 12);
    }
    // the back face: the extruder's fan grille, a rounded opening 27 tall
    // 13.2 under the top, about 36 wide, vertical slats, the motor's dark
    // body behind it (photo of the back face)
    const g1 = top - 13.2, g0 = g1 - 27;
    b.box(M.black, back + 1, back + 30, -16, 16, g0, g1);
    b.box(M.hole, back - 0.3, back + 0.2, -18, 18, g0, g1);
    for (let v = -16.5; v < 16.5; v += 4) b.box(M.shell, back - 0.5, back, v, v + 2, g0, g1);
    // under its back: the part cooling blower's round intake, a screw in
    // each back corner
    const ub = back + 24, br = 0.6 * bw;
    b.cyl(M.hole, br, ub, 0, bot - 0.2, bot + 0.05, 32);
    b.place(new THREE.TorusGeometry(br, 1.2, 6, 32).rotateX(Math.PI / 2), M.black, ub, bot - 0.1, 0);
    for (const s of [-1, 1]) b.cyl(M.silver, 2, back + 8, s * (bw - 10), bot - 0.3, bot + 0.05, 10);
    // the belts' clamps on its sides, at its width under the beam
    const wb = this.halfWidthAt(this.BEAM_DX);
    for (const s of [-1, 1]) for (const h of [this.hA, this.hB]) {
      const hh = h - this.nozzleY;
      const cx = this.BEAM_DX + (h === this.hA ? BELT_DX.A : BELT_DX.B);
      b.box(M.black, cx - 6, cx + 6, s * (wb - 1), s * (wb + 4), hh - 6, hh + 6);
    }
    b.into(carriage);
    // the blower's impeller, seen through its intake
    const { fan, rotor } = makeFan(10, M.black, M.fanBlade, 11);
    fan.position.set(ub, bot - 0.4, 0);
    carriage.add(fan);
    return { carriage, rotor };
  }

  // A tool's bundle (its two cords and its tube) from the tool's nozzle at
  // (x, y) to dock i's ports: one mesh of the cords and their clips, one of
  // the tube. One curve for the bundle (cable.ts), the strands alongside it
  // (their offsets carried along the curve, sliding from their places at
  // the boot to theirs at the rail); the tube up out of its clip and down
  // into its coupler beside the cords' relief
  private bundle(x: number, y: number, i: number, cords: THREE.Mesh, ptfe: THREE.Mesh): void {
    const z0 = this.nozzleY - D.drop + 99 + BOOT_H; // the boot's top
    const px = this.portX(), py = this.portY(i), ceil = this.TOP - 2; // the lid glass's underside
    const zr = this.LOW + HOUSING[0] + HOUSING[1]; // the relief's top
    const v0 = (STRANDS[0][0] + STRANDS[1][0]) / 2, d0 = (STRANDS[0][2] + STRANDS[1][2]) / 2; // the cords' middle
    const d = Math.hypot(px - x - BOOT_U, py - y);
    const lean = LEAN * Math.min(1, Math.max(0, (LEAN_FAR - d) / (LEAN_FAR - LEAN_NEAR)));
    const a: Vec = [x + BOOT_U, y + v0, z0], e: Vec = [px, py + d0, zr];
    const mid = cableCurve({ pos: a, dir: [0, lean, 1] }, { pos: e, dir: [0, -lean, 1] }, BUNDLE_LEN - (zr - this.LOW), 48, ceil - 10).points;
    const n = mid.length;
    // a side vector carried along the curve (parallel transport from +Y)
    const tang = mid.map((_, k) => {
      const p = mid[Math.max(0, k - 1)], q = mid[Math.min(n - 1, k + 1)];
      const t = new THREE.Vector3(q[0] - p[0], q[1] - p[1], q[2] - p[2]);
      return t.lengthSq() > 0 ? t.normalize() : new THREE.Vector3(0, 0, 1);
    });
    const side: THREE.Vector3[] = [];
    let sv = new THREE.Vector3(0, 1, 0);
    for (let k = 0; k < n; k++) {
      sv = sv.clone().addScaledVector(tang[k], -sv.dot(tang[k]));
      if (sv.lengthSq() < 1e-9) sv.set(1, 0, 0);
      side.push(sv.normalize());
    }
    const black: THREE.BufferGeometry[] = [];
    const strands: Vec[][] = [];
    for (const [v, r, dy, isPtfe] of STRANDS) {
      const ob = v - v0, or = dy - d0;
      const s0: Vec = [x + BOOT_U, y + v, z0], s1: Vec = [px, py + dy, zr];
      const pts: Vec[] = mid.map((m, k) => {
        const f = k / (n - 1), off = ob + (or - ob) * f;
        return [m[0] + side[k].x * off, m[1] + side[k].y * off, m[2] + side[k].z * off];
      });
      // land exactly on its own places at both ends
      const c0 = pts[0].map((v2, k) => s0[k] - v2), c1 = pts[n - 1].map((v2, k) => s1[k] - v2);
      for (let k = 0; k < n; k++) {
        const f = k / (n - 1), w0 = (1 - f) ** 3, w1 = f ** 3;
        for (let j = 0; j < 3; j++) pts[k][j] += c0[j] * w0 + c1[j] * w1;
      }
      strands.push(pts);
      const line = pts.map(([X, Y, Z]) => new THREE.Vector3(X, Math.min(Z, ceil - r), -Y));
      if (isPtfe) {
        // up out of its clip, down into its coupler
        line.unshift(new THREE.Vector3(x + BOOT_U, this.nozzleY - D.drop + PTFE_TOP, -(y + v)));
        line.push(new THREE.Vector3(px, (zr + this.LOW + COUPLER_H) / 2, -(py + dy)), new THREE.Vector3(px, this.LOW + COUPLER_H, -(py + dy)));
        this.setGeom(ptfe, new THREE.TubeGeometry(new THREE.CatmullRomCurve3(line), 72, r, 6, false));
      } else black.push(new THREE.TubeGeometry(new THREE.CatmullRomCurve3(line), 64, r, 6, false));
    }
    // the clips binding them, about every 70 mm (the points are even along
    // the curve): a band around all three
    for (let k = 8; k < n - 6; k += 8) {
      const c = new THREE.Vector3();
      for (const st of strands) c.add(new THREE.Vector3(st[k][0], st[k][1], st[k][2]));
      c.multiplyScalar(1 / strands.length);
      let rad = 0;
      strands.forEach((st, j) => (rad = Math.max(rad, c.distanceTo(new THREE.Vector3(st[k][0], st[k][1], st[k][2])) + STRANDS[j][1] + 0.8)));
      const t = new THREE.Vector3(tang[k].x, tang[k].z, -tang[k].y);
      const g = new THREE.CylinderGeometry(rad, rad, 5, 12, 1, true);
      g.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), t));
      g.translate(c.x, Math.min(c.z, ceil - rad), -c.y);
      black.push(g);
    }
    const parts = black.map((g) => (g.index ? g.toNonIndexed() : g));
    this.setGeom(cords, mergeGeometries(parts));
    black.forEach((g) => g.dispose());
    parts.forEach((g) => g.dispose());
  }

  private setGeom(m: THREE.Mesh, g: THREE.BufferGeometry): void {
    m.geometry.dispose();
    m.geometry = g;
  }

  // The carriage's cable, from its relief's top on the carriage (nozzle at
  // x, y) to its elbow boot
  private carriageCable(x: number, y: number): void {
    const [px, py, pz, dir] = this.cablePort();
    const z0 = this.railY - 12 + CBOOT_H[0] + CBOOT_H[1]; // the body's top is the rail's underside
    const c = cableCurve({ pos: [x + CBOOT[0], y + CBOOT[1], z0], dir: [0, 0, 1] }, { pos: [px, py, pz], dir }, CABLE_LEN, 48, this.TOP - 2 - 4);
    const pts = c.points.map(([X, Y, Z]) => new THREE.Vector3(X, Z, -Y));
    this.setGeom(this.headCable, new THREE.TubeGeometry(new THREE.CatmullRomCurve3(pts), 64, 4, 8, false));
  }

  // An owner's add-on, not stock (Peripherals, third party: setPurgeBin): a purge bin with a nozzle wiper pad beside
  // the purge spot, hung on a hanger on the electronics bay's face under the
  // docks. A generic stand-in, plain boxes, not any published model:
  // - the hanger: a 3 mm plate 100 mm along Y, flush with the back glass,
  //   on two hooks 58 mm apart in height, an 18 mm ledge resting on the
  //   nozzle shelf at its dock end and a 10 mm hook over the back end
  //   step's lower piece (its top 55 mm over the shelf, so the hook rests
  //   3 mm over it) at the top of a
  //   17.5 mm leg at its back end (overall sizes and hook positions only,
  //   from an owner's hanger and photo, 12-21). Flush with the glass, its
  //   ledge ends about 11 mm clear of T3's ooze clip, as on the owner's
  //   printer
  // - the bin: an open box on the plate, its top just under the docked
  //   nozzles' tips, under the purge spot (X 274, Y 255); its depth
  //   and height estimated from the photo
  // - the pad: where OpenCreator's purge wipe expects one (strokes along Y
  //   from Y 246 to 258, stepping from X 265.5 to 267, right of X 262.5,
  //   outside the bed), its top just under a held nozzle's tip, in a holder
  //   on the bin's inboard (-X) side
  // Drawing only: no collisions
  private buildPurgeWiper(): void {
    const { Yb } = this;
    const b = new Batch();
    const tip = this.nozzleY - D.drop; // a held tool's nozzle tip
    const print = mat(0xe3c21c, { roughness: 0.6, metalness: 0 }); // printed parts (the owner's are yellow PLA)
    const shelf = this.BASE + 2 + 300; // the nozzle shelf's top (buildDocks)
    const face = this.BAY; // the bay's face under the docks
    // the hanger, in its own terms: u along the plate from its back end, h
    // up from the ledge's underside (on the shelf), d out of the face
    const hang = (u0: number, u1: number, h0: number, h1: number, d0: number, d1: number): void =>
      b.box(print, face - d1, face - d0, Yb - u1, Yb - u0, shelf + h0, shelf + h1);
    hang(0, 100, -45, -10, 0, 3); // the plate's body
    hang(82.5, 100, -10, 2, 0, 3); // its dock end, up to the ledge
    hang(0, 17.5, -10, 60, 0, 3); // the leg
    hang(0, 17.5, 58, 60, -10, 0); // the leg's hook over the step's lower piece
    hang(74.3, 100, 0, 2, -18, 0); // the ledge on the nozzle shelf
    const silicone = mat(0x111214, { roughness: 0.9, metalness: 0 });
    // the pad: a silicone block over the strokes' strip with a margin, its
    // top 0.8 mm under the tip
    b.box(silicone, 264, 268.5, 244, 260, tip - 12, tip - 0.8);
    // the pad's holder, open at the top, on the bin's inboard (-X) side
    b.box(print, 262.6, 264, 242.5, 261.5, tip - 16, tip - 4);
    b.box(print, 268.5, 269.5, 242.5, 261.5, tip - 16, tip - 4);
    b.box(print, 264, 268.5, 242.5, 244, tip - 16, tip - 4);
    b.box(print, 264, 268.5, 260, 261.5, tip - 16, tip - 4);
    b.box(print, 264, 268.5, 244, 260, tip - 16, tip - 12);
    // the bin: an open box in front of the plate
    const bx0 = 269.5, bx1 = face - 3, by0 = Yb - 99, by1 = Yb - 1;
    const top = tip - 6, bot = top - 130, w = 2;
    b.box(print, bx0, bx1, by0, by1, bot, bot + w); // the floor
    b.box(print, bx0, bx0 + w, by0, by1, bot, top);
    b.box(print, bx1 - w, bx1, by0, by1, bot, top);
    b.box(print, bx0, bx1, by0, by0 + w, bot, top);
    b.box(print, bx0, bx1, by1 - w, by1, bot, top);
    b.into(this.purgeParts);
    this.root.add(this.purgeParts);
  }

  private buildHeads(): void {
    const carriage = this.makeCarriage();
    this.head.add(carriage.carriage);
    this.fanBlades = carriage.rotor;
    const active = this.makeTool(this.nozzleTip);
    active.tool.position.y = -D.drop;
    this.head.add(active.tool);
    this.activeTool = active.tool;
    const parkedTip = mat(C.brass, { metalness: 0.9, roughness: 0.3 });
    DOCKS.forEach(([dx, dy], i) => {
      const parked = this.makeTool(parkedTip);
      parked.tool.position.set(dx, this.nozzleY - D.drop, -dy);
      this.root.add(parked.tool);
      this.docked.push(parked.tool);
      const cords = new THREE.Mesh(new THREE.BufferGeometry(), this.tubeM);
      const ptfe = new THREE.Mesh(new THREE.BufferGeometry(), this.ptfeM);
      this.bundle(dx, dy, i, cords, ptfe);
      this.dockTubes.push(cords, ptfe);
      this.root.add(cords, ptfe);
    });
    this.activeTube = new THREE.Mesh(new THREE.BufferGeometry(), this.tubeM);
    this.activePtfe = new THREE.Mesh(new THREE.BufferGeometry(), this.ptfeM);
    this.headCable = new THREE.Mesh(new THREE.BufferGeometry(), this.tubeM);
    this.root.add(this.activeTube, this.activePtfe, this.headCable);
  }

  // The four spool mounts on the right side: Y and height of each badge
  // The left wall's shroud pockets [y0, y1], front to back: the front one
  // from before its screw to just behind its rod (Y + 24), the back one
  // from just before its screw (photos along the wall)
  // The bay's two grilles [y0, y1, z0, z1] (top-down photo, perspective-
  // corrected; the manual's side view agrees): the chamber exhaust's,
  // about 65 x 58 mm, its top about 20 mm under the dock ledge; the
  // heating intake's, about 62 x 57 mm, 18 mm under it, 16 mm nearer the door
  private bayGrilles(): number[][] {
    const { BASE } = this;
    return [
      [-18, 47, BASE + 182, BASE + 240],
      [-34, 28, BASE + 105, BASE + 162],
    ];
  }

  // The +X side's two hex grilles [y0, y1, z0, z1, fan radius] (photo of
  // the side, perspective-corrected: both come out square; heights from
  // the cabinet's bottom edge, 10 mm up on its feet): the chamber exhaust
  // fan's, 80 mm, in line with the exhaust grille inside; the power
  // supply's, 40 mm (manual)
  private sideGrilles(): number[][] {
    const { OYf, OYb } = this, len = OYb - OYf;
    const f = (u: number) => OYf + u * len;
    return [
      [f(0.11), f(0.31), 246, 328, 39],
      [f(0.83), f(0.925), 218, 259, 19],
    ];
  }

  // The bay's pocket for the dock-side column and the chain [y0, y1, its
  // back X, and the well's X range]: the chain at the screw's Y - 55
  // (buildZ). The well goes down into the base cabinet: the column's
  // carriage rides 36-68 mm under the bed (it stops under the nozzle shelf), so at
  // the bottom of Z travel it is below the chamber floor (a guess at how
  // the real one clears)
  private bayPocket(): [number, number, number, number, number] {
    const zp = this.pocketOf(this.zCols[2]);
    return [this.zCols[2][1] - 55 - 12, zp[1] + 4, this.BAY + 26, D.carrierX - 6, this.BAY + 26]; // the well from under the bracket
  }

  // A column's pocket [y0, y1]: the left wall's shroud, or the bay's face
  private pocketOf([X, Y]: [number, number, number]): [number, number] {
    if (X < 0) return this.leftPockets().find(([p0, p1]) => p0 < Y && Y < p1)!;
    return [Y - 36, Y + 14];
  }

  private leftPockets(): [number, number][] {
    return this.zCols
      .filter(([X]) => X < 0)
      .map(([, Y], _i, all) => (Y === Math.min(...all.map((c) => c[1])) ? [Y - 16, Y + 32] : [Y - 12, Y + 40]) as [number, number])
      .sort((a, c) => a[0] - c[0]);
  }

  private mounts(): [number, number][] {
    const { OYf, OYb } = this, len = OYb - OYf;
    // from photos: 5.5% of the depth in from each end; the upper badges
    // about 85% of the way from the floor to the inlet strip, the lower
    // centered about 151 mm up (perspective-corrected)
    const S = this.LOW - 104;
    const lo = 151, hi = 0.85 * S, yf = OYf + 0.055 * len, yb = OYb - 0.055 * len;
    return [[yf, hi], [yf, lo], [yb, hi], [yb, lo]];
  }

  // The spool holders (L parts: a foot with two pegs into a badge, a
  // honeycomb arm about 120 mm out along +X, a round flange at its end) and
  // a spool on each, as the printer is usually set up; ?nospools in the URL
  // leaves them off (the tested printer has none fitted)
  private buildSpools(): void {
    if (typeof location !== 'undefined' && new URLSearchParams(location.search).has('nospools')) return;
    const { M } = this;
    const b = new Batch();
    const side = this.X1 + 4;
    const flange = mat(0x1a1c20, { roughness: 0.6 });
    const holder = mat(0x8a8e93, { roughness: 0.6 });
    const rot = (g: THREE.BufferGeometry) => g.rotateZ(Math.PI / 2);
    this.mounts().forEach(([y, h], k) => {
      b.box(holder, side, side + 14, y - 12, y + 12, h - 24, h + 8); // foot
      b.box(holder, side + 6, side + 126, y - 11, y + 11, h - 11, h + 11); // arm
      for (let x = side + 16; x < side + 120; x += 14) b.box(M.hole, x, x + 9, y - 11.2, y + 11.2, h - 6, h + 6); // its honeycomb
      b.place(rot(new THREE.CylinderGeometry(24, 24, 3, 24)), holder, side + 127, h + 11, -y); // flange
      const fil = mat(SPOOLS[k], { roughness: 0.7, metalness: 0 });
      const cx = side + 66, cy = h + 11 - 27; // its bore (about 55 mm) rests on the arm
      for (const dx of [-32, 32]) b.place(rot(new THREE.CylinderGeometry(98, 98, 4, 36)), flange, cx + dx, cy, -y);
      b.place(rot(new THREE.CylinderGeometry(86, 86, 60, 36)), fil, cx, cy, -y);
    });
    b.into(this.root);
  }

  // Positions belt run i between two points at height h, along X or Y: a
  // band 9 mm tall, its teeth every 2 mm
  private seg(i: number, ax: number, ay: number, bx: number, by: number, h: number): void {
    const m = this.belts[i];
    const len = Math.max(Math.abs(bx - ax), Math.abs(by - ay), 1.5);
    m.position.set((ax + bx) / 2, h, -(ay + by) / 2);
    const alongX = Math.abs(bx - ax) >= Math.abs(by - ay);
    m.scale.set(alongX ? len : 1.5, 9, alongX ? 1.5 : len);
    const map = (m.material as THREE.MeshStandardMaterial).map;
    if (map) map.repeat.set(len / 2, 1);
  }

  update(pos: ArrayLike<number>, dt: number, printer: { profile: PrinterProfile; printState?: string; activeTool?: unknown; chamberLight?: number | null }): void {
    const x = pos[0];
    const y = pos[1];
    this.head.position.set(x, this.nozzleY, -y);
    const bx = x + this.BEAM_DX;
    this.beam.position.x = bx;
    // CoreXY: A = X + Y, B = X - Y
    const rd = printer.profile.rotationDistance.ab;
    this.pulleys[0].rotation.y = ((x + y) / rd) * Math.PI * 2;
    this.pulleys[1].rotation.y = ((x - y) / rd) * Math.PI * 2;
    // belt A from the back right motor, belt B from the front right one,
    // each along its side to the beam, along the beam to the carriage, and
    // back around the left end's idlers; one above the other
    const { hA, hB, xm, xi, yl, yr, ylI, yrI } = this;
    const w = this.halfWidthAt(this.BEAM_DX) + 4;
    const ax = bx + BELT_DX.A, bB = bx + BELT_DX.B; // each belt along its side of the beam
    this.seg(0, xm, yr, ax, yr, hA);
    this.seg(1, ax, yr, ax, y + w, hA);
    this.seg(2, ax, y - w, ax, ylI, hA);
    this.seg(3, ax, ylI, xi, ylI, hA);
    this.seg(4, xi, ylI, xi, yrI, hA);
    this.seg(5, xi, yrI, xm, yrI, hA);
    this.seg(6, xm, yl, bB, yl, hB);
    this.seg(7, bB, yl, bB, y - w, hB);
    this.seg(8, bB, y + w, bB, yrI, hB);
    this.seg(9, bB, yrI, xi, yrI, hB);
    this.seg(10, xi, yrI, xi, ylI, hB);
    this.seg(11, xi, ylI, xm, ylI, hB);
    this.updateChain(this.nozzleY - pos[2]);
    // the active tool's dock stands empty (-1: none on the carriage)
    const t = typeof printer.activeTool === 'number' ? Math.max(-1, Math.min(3, printer.activeTool)) : 0;
    this.docked.forEach((d, i) => (d.visible = i !== t));
    this.dockTubes.forEach((d, i) => (d.visible = Math.floor(i / 2) !== t));
    this.activeTool.visible = t >= 0;
    this.activeTube.visible = this.activePtfe.visible = t >= 0;
    // the cables follow the head: rebuilt when it has moved a mm or the
    // tool changed (written as !(<=) so the first frame, tubeAt NaN, builds)
    if (t !== this.tubeAt.z || !(Math.abs(this.tubeAt.x - x) + Math.abs(this.tubeAt.y - y) <= 1)) {
      this.tubeAt.set(x, y, t);
      if (t >= 0) this.bundle(x, y, t, this.activeTube, this.activePtfe);
      this.carriageCable(x, y);
    }
    const spin = printer.printState === 'printing' ? 1 : 0.15;
    // at most 0.35 rad a frame: faster reads as spinning backward (7 blades)
    for (const r of this.chamberFans) r.rotation.y += Math.min(dt * spin * 30, 0.35);
    // the chamber light: lit where nothing reports it (the plain sim)
    const level = printer.chamberLight ?? 1;
    if (level !== this.lightLevel) {
      this.lightLevel = level;
      this.lightBar.emissiveIntensity = 1.2 * level;
      this.lightBar.color.setScalar(0.55 + 0.45 * level); // off: a grey diffuser
      this.lamp.intensity = 0.55 * level;
    }
  }
}
