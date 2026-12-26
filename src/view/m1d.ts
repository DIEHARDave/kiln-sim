// The Sovol M1D, built procedurally from Sovol's product photos: an open
// black frame on four posts under a deep top band (silver sides and front
// corners, the front black with the touchscreen on the left and the logo on
// the right), open at the top. Its gantry flies on four screws over a fixed
// bed: a beam with two gray heads, the left one with its own nozzle (T0),
// the right one changing between six (T1-T6) parked in a row of docks along
// the gantry's back. A cable for each nozzle arches out of the connector
// box on the back rim and down to it. T0's spool hangs on the left side,
// the six others stand beside the printer in a two-tier rack; their
// filaments go into the feeder behind the right back post, out of its inner
// side in white tubes, up the outside of the connector box and along their
// nozzles' cables.
//
// Coordinates as scene.ts: printer X -> three x, printer Y -> three -z,
// printer Z -> three y (up). The bed's top is at BED_H and stays there; the
// nozzles are at BED_H + Z. The docks' places are Sovol's
// (_change_nozzle_var); the proportions are from the photos, not measured.
//
// This file may be distributed under the terms of the GNU GPLv3 license.

import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';
import type { PrinterProfile } from '../sim/profiles';
import type { M1dState } from '../emu/m1dfollow';
import { cableCurve, type Vec } from './cable';

// the body, round the gantry's middle
const X0 = -90, X1 = 450, Y0 = -90, Y1 = 460;
const H = 640, BAND = 535;      // the top, the top band's lower edge
const POST = 46;
const BASE_H = 42;
const BED_H = 120;
// the bed: the plate, its carrier a little wider
const PLATE = { x0: 0, x1: 340, y0: -12, y1: 312 };
// the docks (nozzle_changer.cfg's nozzle_park_pos)
export const M1D_DOCKS = { x: [55.5, 97.5, 139.5, 181.5, 223.5, 265.5], y: 357.25 };
const LIFT_WORK = -2.6;         // T0's lift with the nozzle down to work
// the gantry (heights over the nozzle)
const BEAM = { y0: 14, y1: 32, h0: 86, h1: 106 };
const HEAD = { w: 58, y0: -46, y1: 13, h0: 12, h1: 100 };
const UNIT_H = 66;              // a nozzle's unit, tip to the cable's boot
const RAIL_X = [-52, 412];
// the connector box: hung on the back, its top over the rim; T0's cable
// first, then T1-T6
const BOX = { x0: -22, x1: 412, y0: Y1 - 40, y1: Y1 + 44, h0: BAND - 6, h1: H + 36 };
const PLUGS = { x: (i: number) => 32 + i * 56, y: Y1 + 20, h: H + 52 };
// the rack beside the printer and the feeder on the right back post
const RACK = { x0: 510, x1: 778, y0: -60, y1: 150, h: 420 };
const SPOOL_R = 94, SPOOL_W = 64;
// the feeder, behind the right back post: its ports on the outer side
const FEEDER = { x0: X1 - 58, x1: X1 + 4, y0: Y1 + 2, y1: Y1 + 58, h0: 292, h1: 520 };
const LANE = { y: FEEDER.y0 + 38, h: (i: number) => FEEDER.h1 - 201 + i * 35 };  // T1-T6's ports, 1 at the bottom
// where a filament's tube runs up the connector box's back
const RISER = { x: (i: number) => PLUGS.x(i) - 14, y: BOX.y1 + 3 };

const C = {
  black: 0x2b2d31, silver: 0xc9ccd0, steel: 0xb9bec6, head: 0xc6c8cb, pei: 0x222326,
  plate: 0xc3c6ca, cable: 0x111214, dark: 0x0e0f11,
};
// each tool's filament, as the photos' spools: T0, T1-T6
const COLORS = [0x77797d, 0x1a22e0, 0xe51fe0, 0x27cfd0, 0xf0e52a, 0x5fd62a, 0xe3262a];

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

const logo = (text: string, color: string) => canvasTexture(512, 96, (c) => {
  c.fillStyle = color;
  c.textBaseline = 'middle';
  c.textAlign = 'center';
  c.font = '800 66px "Noto Sans", Arial, sans-serif';
  c.fillText(text, 256, 50, 500);
});

const M = {
  black: mat(C.black, { roughness: 0.55 }),
  silver: mat(C.silver, { roughness: 0.42, metalness: 0.45 }),
  steel: mat(C.steel, { metalness: 0.9, roughness: 0.25 }),
  head: mat(C.head, { roughness: 0.4, metalness: 0.1 }),
  plate: mat(C.plate, { metalness: 0.7, roughness: 0.35 }),
  cable: mat(C.cable, { roughness: 0.5 }),
  dark: mat(C.dark, { roughness: 0.8 }),
  sleeve: mat(0xf1f3f5, { roughness: 0.35, metalness: 0, transparent: true, opacity: 0.38, depthWrite: false }),
};

// a box from printer coordinates (x, Y, height ranges), corners rounded by r
function box(parent: THREE.Object3D, m: THREE.Material, x0: number, x1: number, y0: number, y1: number, h0: number, h1: number, r = 0): THREE.Mesh {
  const w = x1 - x0, d = y1 - y0, hh = h1 - h0;
  const rr = Math.min(r, Math.min(w, d, hh) / 2 - 0.01);
  const g = rr > 0.2 ? new RoundedBoxGeometry(w, hh, d, 3, rr) : new THREE.BoxGeometry(w, hh, d);
  const mesh = new THREE.Mesh(g, m);
  mesh.position.set((x0 + x1) / 2, (h0 + h1) / 2, -(y0 + y1) / 2);
  parent.add(mesh);
  return mesh;
}

function cylV(parent: THREE.Object3D, m: THREE.Material, r: number, X: number, Y: number, h0: number, h1: number, seg = 16): THREE.Mesh {
  const mesh = new THREE.Mesh(new THREE.CylinderGeometry(r, r, h1 - h0, seg), m);
  mesh.position.set(X, (h0 + h1) / 2, -Y);
  parent.add(mesh);
  return mesh;
}

function cylX(parent: THREE.Object3D, m: THREE.Material, r: number, x0: number, x1: number, Y: number, h: number, seg = 16): THREE.Mesh {
  const mesh = new THREE.Mesh(new THREE.CylinderGeometry(r, r, Math.abs(x1 - x0), seg).rotateZ(Math.PI / 2), m);
  mesh.position.set((x0 + x1) / 2, h, -Y);
  parent.add(mesh);
  return mesh;
}

// a tube through points in printer coordinates, in the mesh `at` (its old one gone)
function tube(at: THREE.Mesh, r: number, pts: Vec[], seg = 32): void {
  const P = pts.map((p) => new THREE.Vector3(p[0], p[2], -p[1]));
  at.geometry.dispose();
  at.geometry = new THREE.TubeGeometry(new THREE.CatmullRomCurve3(P), seg, r, 7);
}

// a spool, its axis along X, centered
function spool(color: number): { g: THREE.Group; fil: THREE.MeshStandardMaterial } {
  const g = new THREE.Group();
  for (const s of [-1, 1]) cylX(g, M.black, SPOOL_R, s * SPOOL_W / 2 - 2, s * SPOOL_W / 2 + 2, 0, 0, 48);
  const fil = mat(color, { roughness: 0.5 });
  cylX(g, fil, SPOOL_R - 10, -SPOOL_W / 2, SPOOL_W / 2, 0, 0, 48);
  for (const s of [-1, 1]) cylX(g, M.dark, 27, s * SPOOL_W / 2 - 2.6, s * SPOOL_W / 2 + 2.6, 0, 0, 32);
  return { g, fil };
}

interface Drawn { head: boolean; x: number; y: number; h: number }

export class M1dModel {
  root = new THREE.Group();
  /** The USB camera (the Camera card): at the front, over the bed, clear of the
   *  parked heads.
   *  Model coordinates (x, height, -Y) */
  chamberCam = { pos: [128, 380, 60], look: [128, 30, -128], fov: 70 };
  bed = new THREE.Group();
  beam = new THREE.Group();
  head = new THREE.Group();       // the left head (T0)
  bedHeat!: THREE.MeshStandardMaterial;
  nozzleTip!: THREE.MeshStandardMaterial;
  fanBlades = new THREE.Group();
  nozzleY = BED_H;
  partY = 0;
  fixedBed = true;
  toolColors = COLORS.slice();

  private right = new THREE.Group();      // the right head (T1-T6)
  private gantry = new THREE.Group();     // all that rides on the four screws
  private tips: THREE.MeshStandardMaterial[] = [];
  private docked: THREE.Group[] = [];
  private held: THREE.Group[] = [];
  private cables: THREE.Mesh[] = [];      // T0-T6
  private sleeves: THREE.Mesh[] = [];     // the white tubes they run in
  private tubes: THREE.Mesh[] = [];       // the filaments, T0-T6: along the cables
  private feeds: THREE.Group[] = [];      // T0-T6: spool to connector box
  private spools: THREE.Group[] = [];
  private leds: THREE.MeshStandardMaterial[] = [];
  private drawn: (Drawn | null)[] = COLORS.map(() => null);
  private screenFace: THREE.Mesh | null = null;

  constructor(_profile: PrinterProfile) {
    this.buildFrame();
    this.buildBed();
    this.buildGantry();
    this.buildSpools();
    this.root.add(this.bed, this.gantry);
    this.gantry.add(this.beam, this.head, this.right);
    this.show({ x: -8.9, x1: 368.4, y: 0, z: 200, lift: 0, head: null,
      docked: Array(6).fill(true), lanes: Array(6).fill(true), spool0: true, temps: [] });
  }

  private buildFrame(): void {
    const r = this.root;
    // the base: a shallow tray on feet, its rim low
    box(r, M.black, X0, X1, Y0, Y1, 10, 26, 4);
    for (const [y0, y1] of [[Y0, Y0 + 16], [Y1 - 16, Y1]]) box(r, M.black, X0, X1, y0, y1, 10, BASE_H, 4);
    for (const [x0, x1] of [[X0, X0 + 16], [X1 - 16, X1]]) box(r, M.black, x0, x1, Y0, Y1, 10, BASE_H, 4);
    for (const x of [X0 + 26, X1 - 26]) for (const y of [Y0 + 26, Y1 - 26]) cylV(r, M.dark, 16, x, y, 0, 10, 24);
    // the posts, and the braces under the band
    for (const [x, sx] of [[X0, 1], [X1 - POST, -1]]) for (const [y, sy] of [[Y0, 1], [Y1 - POST, -1]]) {
      box(r, M.black, x, x + POST, y, y + POST, 10, BAND + 4, 7);
      const brace = box(r, M.black, -5, 5, -44, 44, -5, 5);
      brace.position.set(sx > 0 ? x + POST - 6 : x + 6, BAND - 28, -(sy > 0 ? y + POST + 22 : y - 22));
      brace.rotation.x = sy * -Math.PI / 4;
    }
    // the top band: silver sides wrapping round the front corners, the front
    // between them black, the back black
    const T = 26, WRAP = 74;
    for (const [x0, x1] of [[X0, X0 + T], [X1 - T, X1]]) box(r, M.silver, x0, x1, Y0, Y1 - 60, BAND, H, 6);
    box(r, M.silver, X0, X0 + WRAP, Y0, Y0 + T, BAND, H, 6);
    box(r, M.silver, X1 - WRAP, X1, Y0, Y0 + T, BAND, H, 6);
    box(r, M.black, X0 + WRAP - 3, X1 - WRAP + 3, Y0 + 1, Y0 + T, BAND, H - 0.5, 3);
    box(r, M.black, X0, X1, Y1 - 62, Y1 - 36, H - 34, H, 4);
    box(r, M.black, X0, X1, Y1 - T, Y1, BAND, H, 5);
    for (const [x0, x1] of [[X0, X0 + T], [X1 - T, X1]]) box(r, M.black, x0, x1, Y1 - 62, Y1, BAND, H, 5);
    // the connector box, vents in its back, a plug for each cable
    box(r, M.black, BOX.x0, BOX.x1, BOX.y0, BOX.y1, BOX.h0, BOX.h1, 24);
    for (let k = 0; k < 7; k++) for (let j = 0; j < 7; j++) {
      const x = 32 + k * 56 - 42;
      box(r, M.dark, x, x + 24, BOX.y1 - 0.5, BOX.y1 + 0.4, BOX.h0 + 34 + j * 10, BOX.h0 + 38 + j * 10);
    }
    for (let i = 0; i < 7; i++) {
      box(r, M.dark, PLUGS.x(i) - 13, PLUGS.x(i) + 13, PLUGS.y - 14, PLUGS.y + 14, H + 30, H + 42, 4);
      cylV(r, M.cable, 7, PLUGS.x(i), PLUGS.y, H + 40, PLUGS.h + 6, 14);
    }
    // the touchscreen: a silver bezel on the front's left, leaning back a little
    const s = new THREE.Group();
    s.add(new THREE.Mesh(new RoundedBoxGeometry(138, 86, 12, 3, 5), M.silver));
    const glass = new THREE.Mesh(new THREE.PlaneGeometry(128, 76), mat(0x07080a, { roughness: 0.15 }));
    glass.position.z = 7;
    s.add(glass);
    const tex = canvasTexture(400, 240, (c) => {
      c.fillStyle = '#101216';
      c.fillRect(0, 0, 400, 240);
      c.fillStyle = '#e9ecf1';
      c.font = '800 40px Arial, sans-serif';
      c.textAlign = 'center';
      c.fillText('SOVOL', 200, 70);
      COLORS.forEach((k, i) => {
        c.fillStyle = `#${k.toString(16).padStart(6, '0')}`;
        c.beginPath(); c.arc(50 + i * 50, 130, 17, 0, Math.PI * 2); c.fill();
        c.fillStyle = '#aab2bf';
        c.font = '16px Arial, sans-serif';
        c.fillText(`T${i}`, 50 + i * 50, 175);
      });
    });
    if (tex) {
      this.screenFace = new THREE.Mesh(new THREE.PlaneGeometry(116, 68), new THREE.MeshBasicMaterial({ map: tex }));
      this.screenFace.position.z = 8;
      s.add(this.screenFace);
    }
    s.position.set(X0 + 128, (BAND + H) / 2 + 4, -Y0 + 10);
    s.rotation.x = -0.12;
    r.add(s);
    // the logo on the front's right
    const lt = logo('SOVOL M1D', '#f2f3f5');
    if (lt) {
      const l = new THREE.Mesh(new THREE.PlaneGeometry(150, 28), new THREE.MeshBasicMaterial({ map: lt, transparent: true }));
      l.position.set(X1 - WRAP - 86, BAND + 40, -Y0 + 0.4);
      r.add(l);
    }
    // the four Z screws with a rod each, their motors in the base's corners
    for (const x of RAIL_X) for (const y of [Y0 + 72, Y1 - 78]) {
      cylV(r, M.steel, 5, x, y, BASE_H, H - 30, 12);
      cylV(r, M.steel, 6, x, y + 20, BASE_H, H - 30, 14);
      box(r, M.black, x - 28, x + 28, y - 26, y + 34, 24, 78, 5);
    }
    const light = new THREE.PointLight(0xffffff, 0.5, 700, 1.4);
    light.position.set(180, BAND - 10, -(Y0 + 60));
    r.add(light);
  }

  private buildBed(): void {
    const b = this.bed, p = PLATE;
    b.position.y = BED_H;
    // (local y 0: the plate's top) the PEI sheet on its silver carrier, on legs
    this.bedHeat = mat(C.pei, { roughness: 0.92, metalness: 0.1, emissive: new THREE.Color(0x7a2200), emissiveIntensity: 0 });
    box(b, this.bedHeat, p.x0, p.x1, p.y0, p.y1, -3, 0, 1);
    box(b, this.bedHeat, 120, 220, p.y0 - 12, p.y0 + 2, -3, 0, 1); // the sheet's tab
    box(b, M.plate, p.x0 - 22, p.x1 + 22, p.y0 + 2, p.y1 - 2, -20, -3, 3);
    for (const x of [30, 310]) box(b, M.black, x - 14, x + 14, p.y0 + 30, p.y1 - 30, -BED_H + 24, -20, 4);
  }

  // A nozzle's unit, its tip at the origin: the hot end, the black body, the
  // boot its cable goes into
  private unit(tool: number, tip: THREE.MeshStandardMaterial): THREE.Group {
    const g = new THREE.Group();
    const cone = new THREE.Mesh(new THREE.ConeGeometry(3.4, 5, 16), tip);
    cone.rotation.x = Math.PI;
    cone.position.y = 2.5;
    g.add(cone);
    box(g, M.steel, -7, 7, -8, 8, 5, 17, 1);
    box(g, M.black, -14, 14, -13, 13, 17, 52, 4);
    box(g, mat(COLORS[tool], { roughness: 0.5 }), -9, 9, -13.6, -13, 30, 40);
    box(g, M.dark, -8, 8, -8, 8, 52, UNIT_H, 3);
    return g;
  }

  // a head: light gray, slots over a round fan opening on its front
  private carriage(g: THREE.Group, blades?: THREE.Group): void {
    const w = HEAD.w / 2, face = -HEAD.y0;
    box(g, M.head, -w, w, HEAD.y0, HEAD.y1, HEAD.h0, HEAD.h1, 6);
    box(g, M.black, -w + 5, w - 5, HEAD.y0 + 6, HEAD.y1 - 2, HEAD.h0 - 5, HEAD.h0 + 2, 2);
    for (let i = 0; i < 4; i++) box(g, M.dark, -17, 17, HEAD.y0 - 0.5, HEAD.y0 + 1, HEAD.h1 - 18 - i * 7, HEAD.h1 - 15 - i * 7);
    const hole = new THREE.Mesh(new THREE.CircleGeometry(14, 32), M.dark);
    hole.position.set(0, HEAD.h0 + 24, face + 0.4);
    g.add(hole);
    const fan = blades ?? new THREE.Group();
    for (let i = 0; i < 7; i++) {
      const arm = new THREE.Group();
      arm.rotation.y = (i / 7) * Math.PI * 2;
      const b = new THREE.Mesh(new THREE.BoxGeometry(2, 0.8, 10), M.black);
      b.position.z = 7;
      b.rotation.z = 0.5;
      arm.add(b);
      fan.add(arm);
    }
    const hub = new THREE.Group();
    hub.rotation.x = Math.PI / 2;
    hub.position.set(0, HEAD.h0 + 24, face + 1);
    hub.add(fan);
    g.add(hub);
    // the cable's inlet on top
    box(g, M.black, -11, 11, -11, 11, HEAD.h1 - 1, HEAD.h1 + 10, 3);
  }

  private buildGantry(): void {
    const g = this.gantry;
    // the side rails and the back bar the docks hang on
    for (const x of RAIL_X) {
      box(g, M.black, x - 9, x + 9, Y0 + 40, Y1 - 46, BEAM.h0 - 26, BEAM.h0 - 6, 2);
      box(g, M.steel, x - 5, x + 5, Y0 + 44, Y1 - 50, BEAM.h0 - 6, BEAM.h0 - 1);
      for (const y of [Y0 + 72, Y1 - 78]) box(g, M.black, x - 20, x + 20, y - 18, y + 34, BEAM.h0 - 40, BEAM.h0 - 10, 4);
    }
    box(g, M.black, RAIL_X[0], RAIL_X[1], M1D_DOCKS.y + 26, M1D_DOCKS.y + 44, 24, 60, 3);
    const tip = () => {
      const m = mat(0xb5892f, { metalness: 0.9, roughness: 0.25, emissive: new THREE.Color(0xff4500), emissiveIntensity: 0 });
      this.tips.push(m);
      return m;
    };
    this.nozzleTip = tip();
    this.carriage(this.head, this.fanBlades);
    this.head.add(this.unit(0, this.nozzleTip));
    this.carriage(this.right);
    M1D_DOCKS.x.forEach((x, i) => {
      // the dock: a bracket off the bar, open to the front, the nozzle in it
      box(g, M.black, x - 18, x + 18, M1D_DOCKS.y + 13, M1D_DOCKS.y + 28, 18, 58, 3);
      for (const s of [-1, 1]) box(g, M.dark, x + s * 16.5 - 2, x + s * 16.5 + 2, M1D_DOCKS.y - 8, M1D_DOCKS.y + 16, 22, 34, 1);
      const m = tip();
      const d = this.unit(i + 1, m);
      d.position.set(x, 0, -M1D_DOCKS.y);
      g.add(d);
      this.docked.push(d);
      const h = this.unit(i + 1, m);
      this.right.add(h);
      this.held.push(h);
    });
    // the beam (moves in Y), its rail on the front, the blocks on the side rails
    box(this.beam, M.black, RAIL_X[0], RAIL_X[1], BEAM.y0 + 2, BEAM.y1, BEAM.h0, BEAM.h1, 2);
    box(this.beam, M.steel, RAIL_X[0] + 14, RAIL_X[1] - 14, BEAM.y0 - 1, BEAM.y0 + 3, BEAM.h0 + 5, BEAM.h0 + 14);
    for (const x of RAIL_X) box(this.beam, M.black, x - 17, x + 17, BEAM.y0 - 14, BEAM.y1 + 12, BEAM.h0 - 2, BEAM.h1 + 6, 4);
  }

  private buildSpools(): void {
    const r = this.root, k = RACK;
    // T0's, on an arm off the left side
    const own = spool(COLORS[0]);
    own.g.position.set(X0 - 58, 300, -270);
    r.add(own.g);
    this.spools.push(own.g);
    cylX(r, M.black, 13, X0 - 100, X0 + 8, 270, 300, 20);
    box(r, M.black, X0 - 2, X0 + 12, 252, 288, BASE_H - 10, BAND + 6, 3);
    // the rack: two black sides with a ring pressed in, two rods a tier
    for (const x of [k.x0, k.x1 - 8]) {
      box(r, M.black, x, x + 8, k.y0, k.y1, 0, k.h, 3);
      for (const R of [62, 74]) {
        const ring = new THREE.Mesh(new THREE.TorusGeometry(R, 1.5, 8, 48), M.dark);
        ring.rotation.y = Math.PI / 2;
        ring.position.set(x === k.x0 ? x - 0.3 : x + 8.3, 190, -(k.y0 + k.y1) / 2);
        r.add(ring);
      }
    }
    box(r, M.black, k.x0, k.x1, k.y1 - 8, k.y1, 0, 40, 2);
    const yc = (k.y0 + k.y1) / 2;
    const tiers = [118, 322];
    for (const h of tiers) for (const s of [-1, 1]) cylX(r, M.dark, 9, k.x0, k.x1, yc + s * 52, h - SPOOL_R + 4, 18);
    // the feeder on the right back post: a column of ports, a light and a
    // number for each on the strip in front of them
    const f = FEEDER, strip = f.y0 + 26;
    box(r, M.black, f.x0, f.x1, f.y0, f.y1, f.h0, f.h1, 5);
    box(r, M.black, f.x1 - 8, f.x1 + 5, f.y0, strip, f.h0, f.h1, 4);
    const filament = (i: number) => mat(COLORS[i], { roughness: 0.4 });
    // the filament's still part, spool to connector box: in the open, then in
    // its tube (which stays when the lane is empty)
    const feed = (i: number, open: Vec[], sleeved: Vec[]) => {
      const g = new THREE.Group();
      for (const pts of [open, sleeved]) {
        const t = new THREE.Mesh(new THREE.BufferGeometry(), filament(i));
        tube(t, 1.8, pts, 64);
        g.add(t);
      }
      const w = new THREE.Mesh(new THREE.BufferGeometry(), M.sleeve);
      tube(w, 3, sleeved, 64);
      r.add(g, w);
      this.feeds.push(g);
    };
    // up the box's back, held at its top edge
    const riser = (i: number): Vec[] => {
      const x = RISER.x(i), y = RISER.y;
      box(r, M.dark, x - 5, x + 5, BOX.y1 - 4, y + 5, BOX.h1 - 14, BOX.h1 - 8, 1);
      return [[x, y + 6, BOX.h0 - 24], [x, y + 1, BOX.h0 + 24], [x, y, BOX.h0 + 70], [x, y, BOX.h1 - 8]];
    };
    // T0's: off its spool and up the back's left
    feed(0, [[X0 - 58, 270 + SPOOL_R - 14, 330], [X0 - 60, 400, 380]],
      [[X0 - 60, 400, 380], [X0 - 48, Y1 + 10, 420], [X0 - 5, RISER.y + 8, 448], [X0 + 58, RISER.y + 14, 474], ...riser(0)]);
    // the feeder's own cable, up into the box
    const own0 = new THREE.Mesh(new THREE.BufferGeometry(), M.cable);
    tube(own0, 4, [[f.x0 + 30, f.y1 - 18, f.h1 - 4], [f.x0 + 28, f.y1 - 12, f.h1 + 34], [f.x0 + 14, f.y1 + 6, f.h1 + 78], [f.x0 + 2, BOX.y1 + 12, f.h1 + 84], [f.x0 - 4, BOX.y1 - 6, f.h1 + 70]], 32);
    r.add(own0);
    for (let i = 0; i < 6; i++) {
      // the bottom tier T1-T3, the top one T4-T6
      const s = spool(COLORS[i + 1]);
      const x = k.x0 + 54 + (i % 3) * 80, h = tiers[i < 3 ? 0 : 1];
      s.g.position.set(x, h, -yc);
      r.add(s.g);
      this.spools.push(s.g);
      const p: Vec = [f.x1, LANE.y, LANE.h(i)];
      cylX(r, M.steel, 5, p[0], p[0] + 7, p[1], p[2], 16);
      const led = mat(0x1d3a1d, { emissive: new THREE.Color(0x52ff3a), emissiveIntensity: 0 });
      this.leds.push(led);
      box(r, led, f.x1 + 4.5, f.x1 + 5.4, f.y0 + 8, f.y0 + 18, p[2] + 3, p[2] + 6);
      const num = canvasTexture(64, 64, (c) => {
        c.fillStyle = '#e9ecf1';
        c.font = '700 52px Arial, sans-serif';
        c.textAlign = 'center';
        c.textBaseline = 'middle';
        c.fillText(`${i + 1}`, 32, 34);
      });
      if (num) {
        const n = new THREE.Mesh(new THREE.PlaneGeometry(10, 10), new THREE.MeshBasicMaterial({ map: num, transparent: true }));
        n.rotation.y = Math.PI / 2;
        n.position.set(f.x1 + 5.4, p[2] - 6, -(f.y0 + 13));
        r.add(n);
      }
      // off the spool into its port; out of the feeder's inner side, the
      // farthest lowest, across behind the frame and up the box
      const out = f.h0 + 26 + i * 15, rx = RISER.x(i + 1), y = f.y1 - 20;
      feed(i + 1,
        [[x, yc + SPOOL_R - 14, h + 20], [x - 10, k.y1 + 50, h + 90], [p[0] + 70, p[1] - 40, p[2] + 8], [p[0] + 6, p[1], p[2]]],
        [[f.x0 + 2, y, out], [f.x0 + (rx - f.x0) * 0.3 - 6, y + 14, out + 8], [f.x0 + (rx - f.x0) * 0.8, y + 10, out + 70], ...riser(i + 1)]);
    }
    for (let i = 0; i < 7; i++) {
      const c = new THREE.Mesh(new THREE.BufferGeometry(), M.cable);
      const t = new THREE.Mesh(new THREE.BufferGeometry(), filament(i));
      const w = new THREE.Mesh(new THREE.BufferGeometry(), M.sleeve);
      r.add(c, t, w);
      this.cables.push(c);
      this.sleeves.push(w);
      this.tubes.push(t);
    }
  }

  setPowered(on: boolean): void {
    if (this.screenFace) this.screenFace.visible = on;
  }

  // tool i's cable and filament, to where its nozzle is (its top at x, y, h)
  private line(i: number, head: boolean, x: number, y: number, h: number): void {
    const o = this.drawn[i];
    if (o && o.head === head && Math.abs(o.x - x) + Math.abs(o.y - y) + Math.abs(o.h - h) < 1) return;
    this.drawn[i] = { head, x, y, h };
    // the cable: out of its plug straight up, over and down to the nozzle;
    // long enough for the bed's far corner, so it arches higher as the
    // gantry comes up
    const a: Vec = [PLUGS.x(i), PLUGS.y, PLUGS.h];
    const b: Vec = [x, y, h];
    const reach = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
    const run = cableCurve({ pos: a, dir: [0, -0.12, 1] }, { pos: b, dir: [0, -0.1, 1] },
      Math.max(660, reach * 1.12), 40).points as Vec[];
    tube(this.cables[i], 4, run, 48);
    // the filament in its tube: from the top of the box's back over to the
    // cable and along it all the way, across from the plane the cable is in: on the
    // side that shows from the front (a docked nozzle's cable leans left; a
    // head's keeps to one side as it moves, so it never jumps)
    const dx = b[0] - a[0], dy = b[1] - a[1], d = Math.hypot(dx, dy);
    const side = !head && dx < 0 ? 1 : -1;
    const nx = d > 1 ? side * Math.abs(dy) / d : side, ny = d > 1 ? -side * dx * Math.sign(dy || 1) / d : 0;
    const beside = (p: Vec, off: number): Vec => [p[0] + nx * off, p[1] + ny * off, p[2]];
    const way: Vec[] = [[RISER.x(i), RISER.y, BOX.h1 - 8], [RISER.x(i), RISER.y - 1, BOX.h1 + 22], ...run.slice(5).map((p) => beside(p, 6.6))];
    tube(this.tubes[i], 1.8, way, 64);
    tube(this.sleeves[i], 3, way, 64);
  }

  private show(s: M1dState): void {
    const h = BED_H + s.z;
    this.gantry.position.y = h;
    this.beam.position.z = -s.y;
    const lift = s.lift - LIFT_WORK;
    this.head.position.set(s.x, lift, -s.y);
    this.right.position.set(s.x1, 0, -s.y);
    this.line(0, true, s.x, s.y, h + lift + HEAD.h1 + 8);
    M1D_DOCKS.x.forEach((dx, i) => {
      const on = s.head === i;
      this.held[i].visible = on;
      this.docked[i].visible = s.docked[i];
      const there = on || s.docked[i];
      this.cables[i + 1].visible = this.sleeves[i + 1].visible = there;
      this.tubes[i + 1].visible = there && s.lanes[i];
      this.feeds[i + 1].visible = s.lanes[i];
      this.spools[i + 1].visible = s.lanes[i];
      this.leds[i].emissiveIntensity = s.lanes[i] ? 1.4 : 0;
      if (on) this.line(i + 1, true, s.x1, s.y, h + HEAD.h1 + 8);
      else if (there) this.line(i + 1, false, dx, M1D_DOCKS.y, h + UNIT_H);
    });
    this.spools[0].visible = this.feeds[0].visible = this.tubes[0].visible = s.spool0;
    // (T0's tip is the scene's nozzleTip)
    for (let i = 1; i < 7; i++) this.tips[i].emissiveIntensity = 1.2 * Math.max(0, Math.min(1, ((s.temps[i] ?? 0) - 60) / 180));
  }

  update(_pos: ArrayLike<number>, _dt: number, printer?: object): void {
    const s = (printer as { m1d?: M1dState | null } | undefined)?.m1d;
    if (s) this.show(s);
  }
}
