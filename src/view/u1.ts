// The Snapmaker U1, built procedurally from Snapmaker's product photos: a
// white body with rounded vertical corners, open at the top, where a gray
// rim frames the CoreXY gantry and the four toolheads parked in their docks
// along the back. Each head's cable and filament tube rises out of a black
// stalk on the back rim and loops over to the head, wherever it is. On the
// front: a big window with a glass door (its black handle on the right),
// the snapmaker logo top left and the touchscreen top right. Two spools
// hang on each side, one high toward the back and one low toward the front,
// on round hubs in round recesses, with the side's feeder (a gray box, its
// two ports numbered) behind them at the back; the feeders' tubes run round
// the back corners and up the back to the stalks. Inside the black chamber: the bed
// (a dark textured PEI plate on an aluminum carrier) on two lead screws at
// the back, moving down as Z grows (Z homes at its max, the bed at the
// bottom).
//
// Coordinates as scene.ts: printer X -> three x, printer Y -> three -z,
// printer Z -> three y (up). The head's origin is the nozzle's tip, at
// height NOZZLE_Y; the bed's top is at NOZZLE_Y - Z. Positions come from
// Snapmaker's lava/printer.cfg (the plate 270 x 270 from 0, the docks'
// xy_park_position at Y 332.2); proportions from the photos.
//
// This file may be distributed under the terms of the GNU GPLv3 license.

import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';
import type { PrinterProfile } from '../sim/profiles';
import { cableCurve, type Vec } from './cable';

// the body: centered on the plate in X; the docks near its back
const W = 430, DEPTH = 450, H = 460;
const X0 = 135 - W / 2, X1 = X0 + W;
const Y0 = -62, Y1 = Y0 + DEPTH;
const CORNER = 34;        // the vertical corners' radius
const WALL = 10;
const RIM = 22;           // the gray rim's width round the top
const FLOOR = 40;         // the chamber's floor
const NOZZLE_Y = 345;     // Z 275 (the endstop, the bed down) puts the plate just over the floor
const RAIL = 58;          // the gantry's rods, over the nozzle
// the window: the door's opening in the front
const WIN = { x0: -12, x1: 282, h0: 34, h1: 318 };
// the docks (lava/printer.cfg xy_park_position)
const DOCKS: [number, number][] = [[35, 332.2], [102.7, 332.2], [170.2, 332.2], [237.7, 332.2]];
const STALK_Y = Y1 - 14, STALK_H = 90; // the cable stalks on the back rim, their height over it
// the top cover: straight up at the front, its lid sloping back to the roof;
// its two units in the back corners, clear of the outer stalks
const HAT = { top: H + 250, front: H + 125, slopeY: Y0 + 175 };
const HAT_UNITS = [
  { x0: X0 + 6, x1: X0 + 96, y0: Y1 - 84, y1: Y1 - 6, h0: H + 140, h1: H + 242, push: 1 },     // exhaust (left)
  { x0: X1 - 100, x1: X1 - 6, y0: Y1 - 112, y1: Y1 - 6, h0: H + 125, h1: H + 242, push: -1 },  // purifier (right)
];
/** The cover's inside height over a place Y (under the lid or the roof) */
const hatRoof = (y: number) => (y >= HAT.slopeY ? HAT.top : HAT.front + (HAT.top - HAT.front) * Math.max(0, y - Y0) / (HAT.slopeY - Y0));
// the carriage (head coordinates, the nozzle at 0): in front of the nozzle,
// the beam's rods through it; the held head behind it, on the nozzle
const CARRIAGE = { w: 56, y0: -50, y1: -20, rodY: -36, h0: 8, h1: 88 };
const LOOP_LEN = 480;     // stalk to head: an arch over the docks, longer than the reach to any corner
// the spools: two a side, 200 across, 70 wide
const SPOOL_R = 100, SPOOL_W = 70;
const SPOOL_OUT = 5;     // the spool's inner flange, out from the side
const SIDES = [
  // left (x0), right (x1): the high one back, the low one front
  { x: X0, dir: -1, spools: [{ Y: 175, H: 330 }, { Y: 95, H: 128 }], colors: [0x1d1e21, 0xf4c21b], feeder: { Y: Y1 - 40, H: 222 } },
  { x: X1, dir: 1, spools: [{ Y: 175, H: 330 }, { Y: 95, H: 128 }], colors: [0xf1efe8, 0xe0262a], feeder: { Y: Y1 - 40, H: 222 } },
];
// a head: its body over the nozzle (the photos: black, yellow labels, an orange tab)
const HEAD = { w: 48, d: 42, h0: 10, h1: 92 };

const C = {
  body: 0xf2f2f0,
  rim: 0xc9ccd1,
  chamber: 0x141518,
  rod: 0x2a2c30,
  steel: 0xb9bec6,
  head: 0x16171a,
  yellow: 0xf2c230,
  orange: 0xf08a1c,
  carriage: 0xf4f4f2,
  pei: 0x6e5c44,
  plate: 0xb8bcc2,
  hub: 0xf7f7f5,
  flange: 0xc49a6c,     // the cardboard spools
  feeder: 0x8d9197,
  black: 0x111214,
  tube: 0xd9c3a8,       // the tan sleeves
  cable: 0x2b2d31,
};

const mat = (color: number, extra: Partial<THREE.MeshStandardMaterialParameters> = {}) =>
  new THREE.MeshStandardMaterial({ color, roughness: 0.6, metalness: 0.2, ...extra });

// A canvas texture, drawn once (none where there's no DOM, as in the tests)
function canvasTexture(w: number, h: number, draw: (c: CanvasRenderingContext2D) => void): THREE.Texture | null {
  if (typeof document === 'undefined') return null;
  const cv = document.createElement('canvas');
  cv.width = w;
  cv.height = h;
  const ctx = cv.getContext('2d');
  if (!ctx) return null;
  draw(ctx);
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

// "snapmaker": light letters, "snap" bold
const logo = (color: string) => canvasTexture(512, 112, (c) => {
  c.fillStyle = color;
  c.textBaseline = 'middle';
  c.font = 'bold 78px "Noto Sans", "Arial Rounded MT Bold", sans-serif';
  c.fillText('snap', 6, 58);
  const w = c.measureText('snap').width;
  c.font = '300 78px "Noto Sans", Arial, sans-serif';
  c.fillText('maker', 6 + w, 58);
});

// the touchscreen's home page (the photos): the status row, four filament
// dots, a message and the blue button
const screenTexture = () => canvasTexture(480, 320, (c) => {
  c.fillStyle = '#0c0d10';
  c.fillRect(0, 0, 480, 320);
  c.fillStyle = '#16181d';
  c.fillRect(0, 0, 70, 320);
  c.fillStyle = '#9aa3b2';
  for (const y of [80, 150, 220]) { c.beginPath(); c.roundRect(20, y, 30, 30, 6); c.fill(); }
  c.font = '18px sans-serif';
  c.fillText('25°C  ·  25°C  ·  25°C', 90, 30);
  const dots = ['#1d1e21', '#f4c21b', '#f1efe8', '#e0262a'];
  dots.forEach((d, i) => {
    c.fillStyle = '#2a2d33';
    c.beginPath(); c.arc(130 + i * 90, 100, 30, 0, Math.PI * 2); c.fill();
    c.fillStyle = d;
    c.beginPath(); c.arc(130 + i * 90, 100, 22, 0, Math.PI * 2); c.fill();
    c.fillStyle = '#c8ced8';
    c.font = '16px sans-serif';
    c.fillText(`T${i}`, 120 + i * 90, 152);
  });
  c.fillStyle = '#e5e9f0';
  c.font = '20px sans-serif';
  c.fillText('Ready to print', 100, 215);
  c.fillStyle = '#2d6cf6';
  c.beginPath(); c.roundRect(330, 250, 120, 46, 12); c.fill();
  c.fillStyle = '#fff';
  c.font = 'bold 20px sans-serif';
  c.fillText('Start', 365, 280);
});

// the PEI sheet: dark, grainy, the maker's name faint across it
const peiTexture = () => canvasTexture(512, 512, (c) => {
  c.fillStyle = '#6e5c44';
  c.fillRect(0, 0, 512, 512);
  for (let i = 0; i < 9000; i++) {
    const v = 90 + Math.floor(Math.random() * 40);
    c.fillStyle = `rgba(${v},${v - 14},${v - 34},0.35)`;
    c.fillRect(Math.random() * 512, Math.random() * 512, 1.6, 1.6);
  }
  c.fillStyle = 'rgba(255,255,255,0.10)';
  c.font = '300 58px sans-serif';
  c.save();
  c.translate(256, 256);
  c.rotate(-0.08);
  c.fillText('snapmaker', -140, 20);
  c.restore();
});

// a head's front: a yellow stripe, a warning triangle, a small white label
const headFace = () => canvasTexture(128, 220, (c) => {
  c.fillStyle = '#16171a';
  c.fillRect(0, 0, 128, 220);
  c.fillStyle = '#f2c230';
  c.fillRect(0, 0, 10, 220);
  c.fillRect(118, 0, 10, 220);
  c.beginPath();
  c.moveTo(64, 112); c.lineTo(94, 162); c.lineTo(34, 162);
  c.closePath();
  c.fill();
  c.fillStyle = '#16171a';
  c.fillRect(61, 128, 6, 18);
  c.fillStyle = '#e8e8e8';
  c.fillRect(30, 30, 68, 26);
  c.fillStyle = '#16171a';
  c.font = 'bold 16px sans-serif';
  c.fillText('U1', 52, 49);
});

export class U1Model {
  root = new THREE.Group();
  /** The case camera (Snapmaker's internal camera, PAXX's [webcam case]):
   *  under the roof in the chamber's front left, over the gantry, aimed
   *  down at the bed and the docks; its
   *  place a guess, not from the photos (clear of the body's rounded
   *  corner). Model coordinates (x, height, -Y) */
  chamberCam = { pos: [-30, 440, 30], look: [135, 200, -150], fov: 70 };
  bed = new THREE.Group();
  beam = new THREE.Group();
  head = new THREE.Group();
  bedHeat!: THREE.MeshStandardMaterial;
  nozzleTip!: THREE.MeshStandardMaterial;
  fanBlades = new THREE.Group();
  nozzleY = NOZZLE_Y;
  partY = 0;
  // each tool's filament, as the spools: T0/T1 the left side's, T2/T3 the right's
  toolColors = SIDES.flatMap((s) => s.colors);

  private screenFaces: THREE.Mesh[] = [];
  private spoolGroups: THREE.Group[] = []; // T0-T3
  private spoolFils: THREE.MeshStandardMaterial[] = [];
  private docked: THREE.Group[] = [];
  private dockLoops: THREE.Group[] = [];
  private tools: THREE.Group[] = [];      // on the head: one per tool, the held one shown
  private loop = new THREE.Group();       // the held tool's loop
  private loopAt = new THREE.Vector3(1e9, 1e9, -9);
  private belts: THREE.LineSegments;
  private M: Record<string, THREE.MeshStandardMaterial>;
  private hat: THREE.Group | null = null;   // the top cover, built when first put on
  private hatOn = false;
  private peiSheet: THREE.Mesh | null = null;
  private calHole: THREE.Mesh | null = null;
  private fanRotors: THREE.Group[] = [];     // its exhaust and inner fans' blades
  private fanRpm = [0, 0];

  constructor(_profile: PrinterProfile) {
    this.M = {
      body: mat(C.body, { roughness: 0.5, metalness: 0.02, emissive: new THREE.Color(0x3a3a3a) }),
      rim: mat(C.rim, { metalness: 0.55, roughness: 0.4 }),
      chamber: mat(C.chamber, { roughness: 0.8, metalness: 0.1, side: THREE.DoubleSide }),
      rod: mat(C.rod, { metalness: 0.7, roughness: 0.3 }),
      steel: mat(C.steel, { metalness: 0.9, roughness: 0.25 }),
      head: mat(C.head, { roughness: 0.45, metalness: 0.15 }),
      yellow: mat(C.yellow, { roughness: 0.45 }),
      orange: mat(C.orange, { roughness: 0.4, emissive: new THREE.Color(0x5a2a00), emissiveIntensity: 0.3 }),
      carriage: mat(C.carriage, { roughness: 0.35, metalness: 0.05 }),
      plate: mat(C.plate, { metalness: 0.7, roughness: 0.35 }),
      hub: mat(C.hub, { roughness: 0.35, metalness: 0.05 }),
      flange: mat(C.flange, { roughness: 0.85 }),
      feeder: mat(C.feeder, { roughness: 0.5, metalness: 0.3 }),
      black: mat(C.black, { roughness: 0.5 }),
      tube: mat(C.tube, { roughness: 0.45 }),
      cable: mat(C.cable, { roughness: 0.5 }),
    };
    this.buildBody();
    this.buildChamber();
    this.buildBed();
    this.buildGantry();
    this.buildDocks();
    this.buildHead();
    this.buildFront();
    this.buildSides();
    this.root.add(this.bed, this.beam, this.head, this.loop);
    const beltGeom = new THREE.BufferGeometry();
    beltGeom.setAttribute('position', new THREE.BufferAttribute(new Float32Array(8 * 2 * 3), 3));
    this.belts = new THREE.LineSegments(beltGeom, new THREE.LineBasicMaterial({ color: 0x0b0c0f }));
    this.root.add(this.belts);
  }

  // a box from printer coordinates (x, Y, height ranges), corners rounded by r
  private box(parent: THREE.Object3D, m: THREE.Material | THREE.Material[], x0: number, x1: number, y0: number, y1: number, h0: number, h1: number, r = 0): THREE.Mesh {
    const w = x1 - x0, d = y1 - y0, hh = h1 - h0;
    const rr = Math.min(r, Math.min(w, d, hh) / 2 - 0.01);
    const g = rr > 0.2 ? new RoundedBoxGeometry(w, hh, d, 3, rr) : new THREE.BoxGeometry(w, hh, d);
    const mesh = new THREE.Mesh(g, m);
    mesh.position.set((x0 + x1) / 2, (h0 + h1) / 2, -(y0 + y1) / 2);
    parent.add(mesh);
    return mesh;
  }

  private cylV(parent: THREE.Object3D, m: THREE.Material, r: number, X: number, Y: number, h0: number, h1: number, seg = 16): THREE.Mesh {
    const mesh = new THREE.Mesh(new THREE.CylinderGeometry(r, r, h1 - h0, seg), m);
    mesh.position.set(X, (h0 + h1) / 2, -Y);
    parent.add(mesh);
    return mesh;
  }

  private cylX(parent: THREE.Object3D, m: THREE.Material, r: number, x0: number, x1: number, Y: number, h: number, seg = 16): THREE.Mesh {
    const mesh = new THREE.Mesh(new THREE.CylinderGeometry(r, r, Math.abs(x1 - x0), seg).rotateZ(Math.PI / 2), m);
    mesh.position.set((x0 + x1) / 2, h, -Y);
    parent.add(mesh);
    return mesh;
  }

  private decal(parent: THREE.Object3D, tex: THREE.Texture | null, w: number, h: number, at: THREE.Vector3, facing: 'front' | 'back' | 'right' | 'left' = 'front', transparent = true, basic = false): THREE.Mesh | null {
    if (!tex) return null;
    const m = basic ? new THREE.MeshBasicMaterial({ map: tex, transparent })
      : new THREE.MeshStandardMaterial({ map: tex, transparent, roughness: 0.6, metalness: 0.1, depthWrite: !transparent });
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(w, h), m);
    mesh.position.copy(at);
    mesh.rotation.y = { front: 0, back: Math.PI, right: Math.PI / 2, left: -Math.PI / 2 }[facing];
    parent.add(mesh);
    return mesh;
  }

  // a tube through points given in printer coordinates
  private tube(parent: THREE.Object3D, m: THREE.Material, r: number, pts: Vec[], seg = 32): THREE.Mesh {
    const P = pts.map((p) => new THREE.Vector3(p[0], p[2], -p[1]));
    const mesh = new THREE.Mesh(new THREE.TubeGeometry(new THREE.CatmullRomCurve3(P), seg, r, 8), m);
    parent.add(mesh);
    return mesh;
  }

  private buildBody(): void {
    const r = this.root, M = this.M;
    // the walls between the rounded corners; the front one is the window's (buildFront)
    this.box(r, M.body, X0, X0 + WALL, Y0 + CORNER, Y1 - CORNER, 0, H - 6);
    this.box(r, M.body, X1 - WALL, X1, Y0 + CORNER, Y1 - CORNER, 0, H - 6);
    this.box(r, M.body, X0 + CORNER, X1 - CORNER, Y1 - WALL, Y1, 0, H - 6);
    // the corners: quarter round posts
    for (const [x, y, a] of [[X0 + CORNER, Y0 + CORNER, Math.PI * 1.5], [X1 - CORNER, Y0 + CORNER, 0],
      [X1 - CORNER, Y1 - CORNER, Math.PI / 2], [X0 + CORNER, Y1 - CORNER, Math.PI]] as const) {
      const g = new THREE.CylinderGeometry(CORNER, CORNER, H - 6, 24, 1, false, a, Math.PI / 2);
      const m = new THREE.Mesh(g, M.body);
      m.position.set(x, (H - 6) / 2, -y);
      r.add(m);
    }
    // the base, a little in, dark
    this.box(r, M.black, X0 + 12, X1 - 12, Y0 + 12, Y1 - 12, 0, 6, 4);
    // the top: the gray rim round the opening, a screw in each corner
    const top = H, rh = 6;
    this.box(r, M.rim, X0 + CORNER, X1 - CORNER, Y0, Y0 + RIM, top - rh, top, 2);
    this.box(r, M.rim, X0 + CORNER, X1 - CORNER, Y1 - RIM, Y1, top - rh, top, 2);
    this.box(r, M.rim, X0, X0 + RIM, Y0 + CORNER, Y1 - CORNER, top - rh, top, 2);
    this.box(r, M.rim, X1 - RIM, X1, Y0 + CORNER, Y1 - CORNER, top - rh, top, 2);
    for (const [x, y, a] of [[X0 + CORNER, Y0 + CORNER, Math.PI * 1.5], [X1 - CORNER, Y0 + CORNER, 0],
      [X1 - CORNER, Y1 - CORNER, Math.PI / 2], [X0 + CORNER, Y1 - CORNER, Math.PI]] as const) {
      const g = new THREE.CylinderGeometry(CORNER, CORNER, rh, 24, 1, false, a, Math.PI / 2);
      const m = new THREE.Mesh(g, M.rim);
      m.position.set(x, top - rh / 2, -y);
      r.add(m);
      const s = this.cylV(r, M.black, 3.5, x + Math.sign(135 - x) * -12, y + Math.sign(160 - y) * -12, top, top + 0.6, 12);
      s.position.x = x + (x < 135 ? -12 : 12);
      s.position.z = -(y + (y < 160 ? -12 : 12));
    }
    // the inner lip: the rim's dark inside edge
    this.box(r, M.black, X0 + RIM, X1 - RIM, Y0 + RIM, Y0 + RIM + 3, top - 30, top - 2);
    this.box(r, M.black, X0 + RIM, X1 - RIM, Y1 - RIM - 3, Y1 - RIM, top - 30, top - 2);
    // the back: the power inlet and switch low on the left, the ports above
    this.box(r, M.black, X0 + 70, X0 + 110, Y1, Y1 + 2, 18, 58, 3);
    this.box(r, mat(0xd8262a), X0 + 80, X0 + 100, Y1 + 2, Y1 + 3, 44, 54);
    this.box(r, M.black, X0 + 70, X0 + 92, Y1, Y1 + 2, 70, 84, 2);
  }

  private buildChamber(): void {
    const r = this.root, M = this.M;
    // the black chamber inside: its walls and floor (open at the top, under the gantry)
    const ix0 = X0 + WALL + 2, ix1 = X1 - WALL - 2, iy0 = Y0 + WALL + 4, iy1 = Y1 - WALL - 2;
    this.box(r, M.chamber, ix0, ix0 + 2, iy0, iy1, FLOOR, H - 8);
    this.box(r, M.chamber, ix1 - 2, ix1, iy0, iy1, FLOOR, H - 8);
    this.box(r, M.chamber, ix0, ix1, iy1 - 2, iy1, FLOOR, H - 8);
    this.box(r, M.chamber, ix0, ix1, iy0, iy1, FLOOR - 4, FLOOR);
    // the front wall's inside, round the window
    this.box(r, M.chamber, ix0, ix1, iy0, iy0 + 2, WIN.h1, H - 8);
    this.box(r, M.chamber, ix0, ix1, iy0, iy0 + 2, FLOOR, WIN.h0);
    this.box(r, M.chamber, ix0, WIN.x0, iy0, iy0 + 2, WIN.h0, WIN.h1);
    this.box(r, M.chamber, WIN.x1, ix1, iy0, iy0 + 2, WIN.h0, WIN.h1);
    // a soft light inside, as the chamber LED
    const light = new THREE.PointLight(0xfff4e0, 0.6, 520, 1.6);
    light.position.set(135, H - 60, -(Y0 + 40));
    r.add(light);
  }

  private buildBed(): void {
    const b = this.bed, M = this.M;
    // the carrier (aluminum), the PEI sheet on it (local y 0 is the sheet's top)
    this.box(b, M.plate, -14, 284, -14, 290, -16, -2, 4);
    const tex = peiTexture();
    this.bedHeat = mat(C.pei, { map: tex ?? undefined, roughness: 0.85, metalness: 0.15, emissive: new THREE.Color(0x7a2200), emissiveIntensity: 0 });
    this.peiSheet = this.box(b, this.bedHeat, -6, 276, -8, 278, -2, 0, 1);
    // the XYZ offset calibration hole in the carrier, seen with the sheet off
    this.calHole = this.cylV(b, M.black, 7.5, 13, 234.5, -2.4, -1.98, 24);
    this.calHole.visible = false;
    // its frame back to the lead screws
    for (const x of [30, 240]) this.box(b, M.black, x - 18, x + 18, 250, 330, -24, -8, 3);
    this.box(b, M.black, 10, 260, 286, 330, -24, -10, 3);
  }

  private buildGantry(): void {
    const r = this.root, M = this.M;
    const rail = NOZZLE_Y + RAIL;
    const ix0 = X0 + WALL + 14, ix1 = X1 - WALL - 14;
    // Z: two lead screws and two rods at the back
    for (const x of [30, 240]) {
      this.cylV(r, M.steel, 5, x, 318, FLOOR, rail - 30, 12);
      this.cylV(r, M.steel, 4, x + 30, 318, FLOOR, rail - 30);
      this.box(r, M.black, x - 20, x + 46, 306, 330, FLOOR, FLOOR + 30, 3);
    }
    // the Y rails along the sides
    for (const x of [ix0, ix1]) {
      this.box(r, M.rod, x - 8, x + 8, Y0 + WALL + 2, Y1 - 30, rail - 6, rail + 6, 2);
      this.box(r, M.black, x - 22, x + 22, Y1 - 70, Y1 - 28, rail + 6, rail + 42, 4); // the motors at the back
    }
    // the beam (moves in Y): two dark rods along X through the carriage, in
    // front of the nozzle (the head hangs on the carriage's back), blocks on the rails
    const bm = this.beam;
    for (const h of [RAIL + 14, RAIL - 8]) this.cylX(bm, M.rod, 5, ix0 + 6, ix1 - 6, CARRIAGE.rodY, NOZZLE_Y + h);
    for (const x of [ix0, ix1]) this.box(bm, M.black, x - 16, x + 16, CARRIAGE.y0, CARRIAGE.y1, NOZZLE_Y + RAIL - 20, NOZZLE_Y + RAIL + 26, 4);
  }

  // A head, origin at its nozzle's tip: the black body, the yellow-trimmed
  // front, the orange tab on top, the hot end under it
  private makeTool(index: number, live: boolean): THREE.Group {
    const g = new THREE.Group(), M = this.M;
    this.box(g, M.head, -HEAD.w / 2, HEAD.w / 2, -HEAD.d / 2, HEAD.d / 2, HEAD.h0, HEAD.h1, 6);
    this.decal(g, headFace(), HEAD.w - 6, HEAD.h1 - HEAD.h0 - 8, new THREE.Vector3(0, (HEAD.h0 + HEAD.h1) / 2, HEAD.d / 2 + 0.3), 'front', false);
    // the orange tab and the cable's boot on top
    this.box(g, M.orange, -10, 10, -HEAD.d / 2 - 2, -HEAD.d / 2 + 10, HEAD.h1 - 14, HEAD.h1 + 4, 3);
    this.box(g, M.black, -8, 8, -6, 10, HEAD.h1, HEAD.h1 + 14, 3);
    // the hot end
    this.box(g, mat(0x7c828c, { metalness: 0.8, roughness: 0.3 }), -7, 7, -7, 7, 3, HEAD.h0);
    const tip = live ? mat(0xb5892f, { metalness: 0.9, roughness: 0.25, emissive: new THREE.Color(0xff4500), emissiveIntensity: 0 })
      : mat(0xb5892f, { metalness: 0.9, roughness: 0.25 });
    if (live && index === 0) this.nozzleTip = tip;
    const cone = new THREE.Mesh(new THREE.ConeGeometry(3, 4, 16), tip);
    cone.rotation.x = Math.PI;
    cone.position.y = 2;
    g.add(cone);
    return g;
  }

  private buildDocks(): void {
    const r = this.root, M = this.M;
    const rimTop = H;
    DOCKS.forEach(([x, y], i) => {
      // the dock: a black bracket behind the head, a gray shelf under it
      this.box(r, M.black, x - 30, x + 30, y + 22, y + 40, NOZZLE_Y + 20, NOZZLE_Y + 104, 3);
      this.box(r, mat(0xd6d8db, { roughness: 0.45 }), x - 28, x + 28, y - 6, y + 40, NOZZLE_Y + 2, NOZZLE_Y + 10, 3);
      const t = this.makeTool(i, false);
      t.position.set(x, NOZZLE_Y, -y);
      r.add(t);
      this.docked.push(t);
      // the stalk on the back rim, the sleeve's collar on its top
      this.cylV(r, M.black, 7, x, STALK_Y, rimTop - 4, rimTop + STALK_H, 14);
      this.box(r, M.black, x - 14, x + 14, STALK_Y - 12, STALK_Y + 12, rimTop - 6, rimTop + 10, 4);
      this.cylV(r, M.orange, 7.6, x, STALK_Y, rimTop + 6, rimTop + 12, 14);
      const lp = new THREE.Group();
      r.add(lp);
      this.dockLoops.push(lp);
      this.drawLoop(lp, i, x, y);
    });
  }

  // a tool's loop: its tan sleeve (filament tube) and its black cable side by
  // side, from the stalk's top up and over to the head's top
  private drawLoop(g: THREE.Group, i: number, x: number, y: number): void {
    for (const c of g.children) (c as THREE.Mesh).geometry.dispose();
    g.clear();
    const a: Vec = [DOCKS[i][0], STALK_Y, H + STALK_H];
    const b: Vec = [x, y + 2, NOZZLE_Y + HEAD.h1 + 14];
    let { points } = cableCurve({ pos: a, dir: [0, 0.9, 1] }, { pos: b, dir: [0, -0.5, 1] }, LOOP_LEN, 40);
    if (this.hatOn) points = this.fitUnderHat(points);
    const off = (dx: number) => points.map((p) => [p[0] + dx, p[1], p[2]] as Vec);
    this.tube(g, this.M.tube, 3.2, off(-3.5), 48);
    this.tube(g, this.M.cable, 2.6, off(3.5), 48);
  }

  // a loop under the top cover: below the lid and the roof, inside the
  // walls, round the two units (to their open side or under them), then
  // smoothed where it was moved
  private fitUnderHat(points: Vec[]): Vec[] {
    const R = 12; // the sleeve and the cable side by side, and a little air
    const moved = points.map(() => false);
    const clamp = (p: Vec, k: number): Vec => {
      let [x, y, h] = p;
      if (h <= H) return [x, y, h] as Vec;
      const x2 = Math.min(X1 - R, Math.max(X0 + R, x)), y2 = Math.min(Y1 - R, y);
      let h2 = Math.min(h, hatRoof(y2) - R);
      x = x2; y = y2;
      const U = R + 4; // the spline between points bows a little
      for (const u of HAT_UNITS) {
        if (x > u.x0 - U && x < u.x1 + U && y > u.y0 - U && y < u.y1 + U && h2 > u.h0 - U) {
          const side = u.push > 0 ? u.x1 + U : u.x0 - U;
          if (Math.abs(side - x) < Math.abs(h2 - (u.h0 - U))) x = side; else h2 = u.h0 - U;
        }
      }
      if (x !== p[0] || y !== p[1] || h2 !== p[2]) moved[k] = true;
      return [x, y, h2] as Vec;
    };
    const out = points.map((p, k) => clamp(p, k));
    for (let pass = 0; pass < 3; pass++) {
      for (let k = 1; k + 1 < out.length; k++) {
        if (!moved[k] && !moved[k - 1] && !moved[k + 1]) continue;
        const a = out[k - 1], c = out[k + 1];
        const m: Vec = [(a[0] + 2 * out[k][0] + c[0]) / 4, (a[1] + 2 * out[k][1] + c[1]) / 4, (a[2] + 2 * out[k][2] + c[2]) / 4];
        // smoothing must not pull it back up through the roof
        if (m[2] > H) m[2] = Math.min(m[2], hatRoof(m[1]) - R);
        out[k] = m;
      }
    }
    // the smoothing may have pulled a point back in: the last word is the clamp's
    return out.map((p, k) => clamp(p, k));
  }

  private buildHead(): void {
    const h = this.head, M = this.M;
    // the carriage (the photos): white, in front of the nozzle on the beam's
    // rods; the held head clips onto its back, the head's black top showing
    // behind it. On its face the snapmaker logo over the part fan: an orange
    // blower wheel in a round opening
    const c = CARRIAGE, face = -c.y0;   // three z of the carriage's front face
    this.box(h, M.carriage, -c.w / 2, c.w / 2, c.y0, c.y1, c.h0, c.h1, 8);
    const hole = new THREE.Mesh(new THREE.CircleGeometry(13, 32), mat(0x1c1d20, { roughness: 0.8 }));
    hole.position.set(0, c.h0 + 22, face + 0.4);
    h.add(hole);
    const ring = new THREE.Mesh(new THREE.TorusGeometry(13, 1.6, 8, 32), mat(0xeeeeea, { roughness: 0.4 }));
    ring.position.set(0, c.h0 + 22, face + 0.6);
    h.add(ring);
    const wheel = new THREE.Mesh(new THREE.CircleGeometry(10, 24), mat(0xe2673a, { roughness: 0.5, emissive: new THREE.Color(0x5a1a00), emissiveIntensity: 0.25 }));
    wheel.position.set(0, c.h0 + 22, face + 0.8);
    h.add(wheel);
    this.decal(h, logo('#9aa0a8'), 40, 9, new THREE.Vector3(0, c.h0 + 50, face + 0.6), 'front');
    for (let i = 0; i < DOCKS.length; i++) {
      const t = this.makeTool(i, true);
      t.visible = i === 0;
      h.add(t);
      this.tools.push(t);
    }
    // its fan (the scene spins fanBlades): behind the head, unseen but there
    this.fanBlades.position.set(0, 50, 0);
    h.add(this.fanBlades);
  }

  private buildFront(): void {
    const r = this.root, M = this.M;
    const fy = Y0;
    // the front wall round the window
    this.box(r, M.body, X0 + CORNER, X1 - CORNER, fy, fy + WALL, WIN.h1, H - 6);
    this.box(r, M.body, X0 + CORNER, X1 - CORNER, fy, fy + WALL, 0, WIN.h0);
    this.box(r, M.body, X0 + CORNER, WIN.x0, fy, fy + WALL, WIN.h0, WIN.h1);
    this.box(r, M.body, WIN.x1, X1 - CORNER, fy, fy + WALL, WIN.h0, WIN.h1);
    // the door: a black frame and glass, the handle on the right
    const fw = 12;
    this.box(r, M.black, WIN.x0, WIN.x1, fy - 3, fy + 2, WIN.h1 - fw, WIN.h1);
    this.box(r, M.black, WIN.x0, WIN.x1, fy - 3, fy + 2, WIN.h0, WIN.h0 + fw);
    this.box(r, M.black, WIN.x0, WIN.x0 + fw, fy - 3, fy + 2, WIN.h0, WIN.h1);
    this.box(r, M.black, WIN.x1 - fw, WIN.x1, fy - 3, fy + 2, WIN.h0, WIN.h1);
    const glass = new THREE.MeshStandardMaterial({ color: 0xa8b8c8, transparent: true, opacity: 0.12, roughness: 0.05, metalness: 0, depthWrite: false });
    this.box(r, glass, WIN.x0 + fw, WIN.x1 - fw, fy - 1.5, fy, WIN.h0 + fw, WIN.h1 - fw);
    this.box(r, M.black, WIN.x1 - 4, WIN.x1 + 8, fy - 12, fy - 3, (WIN.h0 + WIN.h1) / 2 - 36, (WIN.h0 + WIN.h1) / 2 + 36, 3);
    // the logo top left, the screen top right
    this.decal(r, logo('#5d636b'), 110, 24, new THREE.Vector3(X0 + 110, H - 52, -fy + 0.5));
    const s = new THREE.Group();
    s.add(new THREE.Mesh(new RoundedBoxGeometry(112, 82, 6, 3, 5), M.black));
    const tex = screenTexture();
    if (tex) {
      const face = new THREE.Mesh(new THREE.PlaneGeometry(96, 64), new THREE.MeshBasicMaterial({ map: tex }));
      face.position.z = 3.2;
      s.add(face);
      this.screenFaces.push(face);
    }
    s.position.set(X1 - 112, H - 62, -fy + 1);
    r.add(s);
  }

  // spool geometry, axis along X, its inner face at x 0 (+x outward)
  private spool(color: number): THREE.Group {
    const g = new THREE.Group(), M = this.M;
    const fg = new THREE.CylinderGeometry(SPOOL_R, SPOOL_R, 4, 48).rotateZ(Math.PI / 2);
    for (const x of [2, SPOOL_W - 2]) {
      const f = new THREE.Mesh(fg, M.flange);
      f.position.x = x;
      g.add(f);
    }
    const filMat = mat(color, { roughness: 0.55 });
    this.spoolFils.push(filMat as THREE.MeshStandardMaterial);
    const fil = new THREE.Mesh(new THREE.CylinderGeometry(SPOOL_R - 14, SPOOL_R - 14, SPOOL_W - 8, 40).rotateZ(Math.PI / 2), filMat);
    fil.position.x = SPOOL_W / 2;
    g.add(fil);
    // the hub through it: white, a cap on the outside with the spool's number
    const hub = new THREE.Mesh(new THREE.CylinderGeometry(26, 26, SPOOL_W + 22, 24).rotateZ(Math.PI / 2), M.hub);
    hub.position.x = SPOOL_W / 2 + 8;
    g.add(hub);
    const cap = new THREE.Mesh(new THREE.CylinderGeometry(30, 26, 14, 24).rotateZ(Math.PI / 2), M.hub);
    cap.position.x = SPOOL_W + 22;
    g.add(cap);
    return g;
  }

  private buildSides(): void {
    const r = this.root, M = this.M;
    let n = 0;
    SIDES.forEach((side) => {
      const out = side.dir;
      side.spools.forEach((p, k) => {
        // the round recess round the hub: a light ring set into the side
        const ring = new THREE.Mesh(new THREE.CylinderGeometry(SPOOL_R + 12, SPOOL_R + 12, 4, 48).rotateZ(Math.PI / 2), mat(0xe3e3e0, { roughness: 0.5 }));
        ring.position.set(side.x + out * 1, p.H, -p.Y);
        r.add(ring);
        const s = this.spool(side.colors[k]);
        this.spoolGroups.push(s);
        s.scale.x = out;
        s.position.set(side.x + out * SPOOL_OUT, p.H, -p.Y);
        r.add(s);
        n++;
      });
      // the feeder behind the spools, at the back: a gray box, its two ports numbered
      const f = side.feeder, fx = side.x + out * 2;
      this.box(r, M.feeder, Math.min(fx, fx + out * 34), Math.max(fx, fx + out * 34), f.Y - 26, f.Y + 26, f.H - 40, f.H + 40, 6);
      const ports = [n - 1, n].map((k) => k);
      ports.forEach((k, j) => {
        const py = f.Y - 12 + j * 24;
        this.cylX(r, M.black, 4, fx + out * 34, fx + out * 40, py, f.H + 20);
        this.decal(r, canvasTexture(32, 32, (c) => { c.fillStyle = '#20232a'; c.font = 'bold 26px sans-serif'; c.fillText(String(k), 8, 26); }),
          9, 9, new THREE.Vector3(fx + out * 34.4, f.H - 8, -py), out > 0 ? 'right' : 'left');
      });
      // its two tubes: round the back corner and up the back to the stalks
      const stalks = out < 0 ? [0, 1] : [2, 3];
      stalks.forEach((t, j) => {
        const py = f.Y - 12 + j * 24;
        const sx = DOCKS[t][0];
        const pts: Vec[] = [
          [fx + out * 40, py, f.H + 20],
          [side.x + out * 30, py + 8, f.H + 50],
          [side.x + out * 18, Y1 + 10, f.H + 100 + j * 14],
          [side.x - out * 40, Y1 + 8, f.H + 140 + j * 14],
          [sx, Y1 + 6, H - 40],
          [sx, STALK_Y, H + 8],
        ];
        this.tube(r, M.tube, 2.4, pts, 48);
      });
    });
  }

  setPowered(on: boolean): void {
    for (const f of this.screenFaces) f.visible = on;
  }

  // the belts: each motor at the back along its rail to the beam, along the beam to the carriage
  private updateBelts(x: number, y: number): void {
    const hh = NOZZLE_Y + RAIL + 26;
    const arr = this.belts.geometry.getAttribute('position') as THREE.BufferAttribute;
    const ix0 = X0 + WALL + 14, ix1 = X1 - WALL - 14, yb = Y1 - 49, yf = Y0 + 34;
    const segs: number[][] = [
      [ix0 + 4, yb, ix0 + 4, y + 30], [ix0 + 4, y + 30, x - 26, y + 30],
      [ix1 - 4, yb, ix1 - 4, y + 30], [ix1 - 4, y + 30, x + 26, y + 30],
      [ix0 - 4, yb, ix0 - 4, yf], [ix1 + 4, yb, ix1 + 4, yf],
      [ix0 - 4, yf, ix0 + 4, yf], [ix1 + 4, yf, ix1 - 4, yf],
    ];
    segs.forEach((s, i) => {
      arr.setXYZ(i * 2, s[0], hh, -s[1]);
      arr.setXYZ(i * 2 + 1, s[2], hh, -s[3]);
    });
    arr.needsUpdate = true;
  }

  /** The top cover (the Peripherals card): on top of the rim or not there */
  /** The spools in the lanes (Peripherals): each one's color, null none;
   *  a tool's deposits take its spool's color */
  setSpools(colors: (number | null)[]): void {
    colors.forEach((c, n) => {
      const g = this.spoolGroups[n];
      if (!g) return;
      g.visible = c !== null;
      if (c !== null) {
        this.spoolFils[n]?.color.setHex(c);
        this.toolColors[n] = c;
      }
    });
  }

  setHat(on: boolean): void {
    if (on === this.hatOn && (this.hat || !on)) return;
    this.hatOn = on;
    if (on && !this.hat) this.buildHat();
    if (this.hat) this.hat.visible = on;
    // the loops: under the cover with it, free without
    DOCKS.forEach(([x, y], i) => { if (this.dockLoops[i]) this.drawLoop(this.dockLoops[i], i, x, y); });
    this.loopAt.set(1e9, 1e9, -9);
  }

  /** The build plate (the Peripherals card): the PEI sheet on the bed, or
   *  taken off (the carrier and its calibration hole show) */
  setPlate(on: boolean): void {
    if (this.peiSheet) this.peiSheet.visible = on;
    if (this.calHole) this.calHole.visible = !on;
  }

  /** The top cover's fans (rpm): 0 the exhaust, 1 the inner (filter) fan */
  setFans(rpm: number[]): void {
    this.fanRpm = [rpm[0] || 0, rpm[1] || 0];
  }

  // The top cover, from Snapmaker's photos: a clear smoky shell on the
  // rim, straight up at the front, then a hinged lid sloping back to a
  // flat roof. Inside at the back, two black units: on the left the
  // exhaust fan, blowing out of the back; on the right the purifier, its
  // inner fan (behind a round grille, facing the front) drawing the air
  // through the G3 pre-filter, the coconut-shell carbon and the H12 HEPA
  private buildHat(): void {
    const g = new THREE.Group();
    this.hat = g;
    this.root.add(g);
    const top = HAT.top, frontTop = HAT.front, slopeY = HAT.slopeY;
    // the shell: its side profile (Y, height), swept across the width
    const prof: [number, number][] = [[Y0, H], [Y0, frontTop], [slopeY, top], [Y1, top], [Y1, H]];
    const xs = [X0 + 1, X1 - 1];
    const v = (x: number, p: [number, number]) => [x, p[1], -p[0]];
    const pos: number[] = [];
    const tri = (a: number[], b: number[], c: number[]) => pos.push(...a, ...b, ...c);
    for (let i = 0; i + 1 < prof.length; i++) {
      const a0 = v(xs[0], prof[i]), b0 = v(xs[0], prof[i + 1]), a1 = v(xs[1], prof[i]), b1 = v(xs[1], prof[i + 1]);
      tri(a0, b0, b1); tri(a0, b1, a1);
    }
    for (const x of xs) for (let i = 1; i + 1 < prof.length; i++) tri(v(x, prof[0]), v(x, prof[i]), v(x, prof[i + 1]));
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.computeVertexNormals();
    const clear = new THREE.MeshPhysicalMaterial({ color: 0x9aa0a8, transparent: true, opacity: 0.22, roughness: 0.05,
      metalness: 0, side: THREE.DoubleSide, depthWrite: false });
    const shell = new THREE.Mesh(geo, clear);
    shell.renderOrder = 2;
    g.add(shell);
    // its edges and the lid's frame, darker
    const edges = new THREE.LineSegments(new THREE.EdgesGeometry(geo, 20), new THREE.LineBasicMaterial({ color: 0x5d636b }));
    g.add(edges);
    const frame = mat(0x2b2e33, { roughness: 0.5 });
    // the lid's hinge line across the roof and the strip where it meets the front
    this.box(g, frame, X0 + 2, X1 - 2, slopeY - 3, slopeY + 3, top - 4, top + 1);
    this.box(g, frame, X0 + 2, X1 - 2, Y0 - 1, Y0 + 4, frontTop - 3, frontTop + 2);
    // the base band on the rim: a frame round the open bottom (the cover
    // has no floor: it sits open over the printer)
    const band = mat(0xd7dade, { roughness: 0.35, transparent: true, opacity: 0.75 });
    this.box(g, band, X0, X1, Y0, Y0 + 8, H, H + 10);
    this.box(g, band, X0, X1, Y1 - 8, Y1, H, H + 10);
    this.box(g, band, X0, X0 + 8, Y0, Y1, H, H + 10);
    this.box(g, band, X1 - 8, X1, Y0, Y1, H, H + 10);
    const M = this.M;
    // the exhaust unit (left), its fan in the back wall
    const ex = HAT_UNITS[0];
    this.box(g, M.black, ex.x0, ex.x1, ex.y0, ex.y1, ex.h0, ex.h1, 6);
    this.fanRotors[0] = this.fan(g, (ex.x0 + ex.x1) / 2, ex.y1 + 1, (ex.h0 + ex.h1) / 2, 34, -1);
    // the purifier (right): the filter stack, its inner fan's grille to the front
    const pu = HAT_UNITS[1];
    this.box(g, M.black, pu.x0, pu.x1, pu.y0, pu.y1, pu.h0, pu.h1, 8);
    this.fanRotors[1] = this.fan(g, (pu.x0 + pu.x1) / 2, pu.y0 - 1, (pu.h0 + pu.h1) / 2, 40, 1);
    // the filter's three stages, seen through the side
    [0x8a8f96, 0x1a1a1a, 0xf1f1ec].forEach((c, i) => this.box(g, mat(c, { roughness: 0.9 }),
      pu.x0 - 1, pu.x0 + 2, pu.y0 + 18 + i * 30, pu.y0 + 42 + i * 30, pu.h0 + 14, pu.h1 - 14));
    g.visible = this.hatOn;
  }

  // a fan: a ring and a five-blade rotor facing front (dir 1) or back (-1)
  private fan(parent: THREE.Object3D, X: number, Y: number, h: number, r: number, dir: number): THREE.Group {
    const ring = new THREE.Mesh(new THREE.TorusGeometry(r, 2.5, 8, 32), mat(0x55595f, { metalness: 0.4, roughness: 0.4 }));
    ring.position.set(X, h, -Y);
    parent.add(ring);
    const rotor = new THREE.Group();
    rotor.position.set(X, h, -Y + dir * 0.5);
    const blade = mat(0x2e3135, { roughness: 0.6, side: THREE.DoubleSide });
    rotor.add(new THREE.Mesh(new THREE.CylinderGeometry(r * 0.3, r * 0.3, 4, 20).rotateX(Math.PI / 2), mat(0x3b3f45)));
    for (let i = 0; i < 5; i++) {
      const b = new THREE.Mesh(new THREE.BoxGeometry(r * 0.62, r * 0.34, 1.2), blade);
      b.position.x = r * 0.58;
      b.rotation.x = 0.45;
      const arm = new THREE.Group();
      arm.rotation.z = (i / 5) * Math.PI * 2;
      arm.add(b);
      rotor.add(arm);
    }
    parent.add(rotor);
    return rotor;
  }

  update(pos: ArrayLike<number>, _dt: number, printer?: { activeTool?: unknown }): void {
    // the cover's fans turn as fast as the eye can follow (a tenth of their rpm)
    if (this.hat?.visible) this.fanRotors.forEach((f, i) => { if (f) f.rotation.z += (this.fanRpm[i] / 60) * 2 * Math.PI * _dt * 0.1; });
    const x = pos[0], y = pos[1];
    this.head.position.set(x, NOZZLE_Y, -y);
    this.beam.position.z = -y;
    this.updateBelts(x, y);
    // the held tool on the head, its dock empty; -1: the carriage alone
    const t = typeof printer?.activeTool === 'number' ? Math.max(-1, Math.min(3, printer.activeTool)) : 0;
    this.tools.forEach((g, i) => (g.visible = i === t));
    this.docked.forEach((g, i) => (g.visible = i !== t));
    this.dockLoops.forEach((g, i) => (g.visible = i !== t));
    this.loop.visible = t >= 0;
    if (t >= 0 && (t !== this.loopAt.z || Math.abs(x - this.loopAt.x) + Math.abs(y - this.loopAt.y) > 1)) {
      this.loopAt.set(x, y, t);
      this.drawLoop(this.loop, t, x, y);
    }
    // the held tool's tip glows with the extruder (the scene sets nozzleTip)
    const live = this.tools[Math.max(0, t)];
    const cone = live?.children.find((c) => (c as THREE.Mesh).geometry instanceof THREE.ConeGeometry) as THREE.Mesh | undefined;
    if (cone && cone.material !== this.nozzleTip) cone.material = this.nozzleTip;
  }
}
