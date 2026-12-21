// The 3D view of a linear delta (the FLSun T1, V400): three towers on a round
// base, a carriage on each, a pair of arms from each carriage to the
// effector, and a fixed round bed. The bed stays put; the effector moves
// in X, Y and Z, and the carriages ride at the heights Klipper's delta
// kinematics give for the nozzle's position.
//
// Coordinates as scene.ts: printer X -> three x, printer Y -> three -z,
// printer Z -> three y (up). The bed's surface is at y 0 (the nozzle's
// Z 0). Proportions are a sketch of the T1, scaled by each printer's
// geometry, not measured.
//
// This file may be distributed under the terms of the GNU GPLv3 license.

import * as THREE from 'three';
import type { PrinterProfile } from '../sim/profiles';
import { carriages, towers } from '../sim/delta';

const C = {
  frame: 0x566079,
  rail: 0x9aa3b2,
  carriage: 0x4c566a,
  arm: 0x1d1f24,
  joint: 0xb0b6c2,
  effector: 0x4c566a,
  accent: 0x88c0d0,
  bedPlate: 0x23262d,
  bedSurface: 0x2a2d33, // the T1's black PEI
  hotend: 0x8a919e,
};
const EFFECTOR_R = 40;      // the arms' joints on the effector, from its center
const JOINT_ABOVE = 32;     // the effector's joints above the nozzle tip
const ARM_SPREAD = 50;      // the two arms of a pair, apart
const RAIL_OUT = 22;        // the tower's rail behind the carriage's joints
const BASE_H = 90;          // the base under the bed
const TOP_MARGIN = 45;      // the top plate above the carriages' highest point

export class DeltaModel {
  root = new THREE.Group();
  bed = new THREE.Group();
  beam = new THREE.Group();   // none on a delta (the scene's interface)
  head = new THREE.Group();
  bedHeat: THREE.MeshStandardMaterial;
  nozzleTip: THREE.MeshStandardMaterial;
  fanBlades = new THREE.Group();
  nozzleY = 0;
  partY = 0;
  /** the bed doesn't move: the scene leaves it where it is */
  readonly fixedBed = true;

  private profile: PrinterProfile;
  private towerXY: [number, number][];
  private carriageMeshes: THREE.Group[] = [];
  private arms: THREE.Mesh[] = [];
  private armMat: THREE.MeshStandardMaterial;

  constructor(profile: PrinterProfile) {
    this.profile = profile;
    const g = profile.delta!;
    const mat = (color: number, extra: Partial<THREE.MeshStandardMaterialParameters> = {}) =>
      new THREE.MeshStandardMaterial({ color, roughness: 0.6, metalness: 0.2, ...extra });
    this.towerXY = towers(g);
    const jointR = g.radius + EFFECTOR_R;     // the carriages' joints, from the center
    const railR = jointR + RAIL_OUT;
    const topH = g.endstopZ + Math.sqrt(g.arm * g.arm - g.radius * g.radius) + JOINT_ABOVE + TOP_MARGIN;

    // base and top: rounded triangles around the towers
    const plate = (h: number, y: number) => {
      const shape = new THREE.Shape();
      const corners = this.towerXY.map(([x, yy]) => {
        const s = railR / g.radius + 0.12;
        return new THREE.Vector2(x * s, yy * s);
      });
      corners.forEach((p, i) => (i ? shape.lineTo(p.x, p.y) : shape.moveTo(p.x, p.y)));
      shape.closePath();
      const geo = new THREE.ExtrudeGeometry(shape, { depth: h, bevelEnabled: true, bevelSize: 18, bevelThickness: 4, bevelSegments: 4 });
      geo.rotateX(-Math.PI / 2); // the shape's x, y -> three x, -z; depth -> up
      const m = new THREE.Mesh(geo, mat(C.frame));
      m.position.y = y;
      return m;
    };
    this.root.add(plate(BASE_H - 12, -BASE_H));
    this.root.add(plate(30, topH));

    // towers: a rail each, from the base to the top
    const railH = topH + BASE_H;
    for (const [x, y] of this.towerXY) {
      const s = railR / g.radius;
      const rail = new THREE.Mesh(new THREE.BoxGeometry(30, railH, 30), mat(C.rail, { metalness: 0.6, roughness: 0.35 }));
      rail.position.set(x * s, railH / 2 - BASE_H, -y * s);
      rail.rotation.y = Math.atan2(y, x);
      this.root.add(rail);
    }

    // the bed: a round plate on the base, its surface at y 0
    const bedR = g.printRadius + 12;
    const plateMesh = new THREE.Mesh(new THREE.CylinderGeometry(bedR, bedR, 6, 96), mat(C.bedPlate));
    plateMesh.position.y = -9;
    this.bedHeat = mat(C.bedSurface, { emissive: new THREE.Color(0xff4010), emissiveIntensity: 0, roughness: 0.8 });
    const surface = new THREE.Mesh(new THREE.CylinderGeometry(bedR - 2, bedR - 2, 6, 96), this.bedHeat);
    surface.position.y = -3;
    this.bed.add(plateMesh, surface);
    this.root.add(this.bed);

    // carriages
    for (let i = 0; i < 3; i++) {
      const [x, y] = this.towerXY[i];
      const c = new THREE.Group();
      const s = (jointR + RAIL_OUT / 2) / g.radius;
      const body = new THREE.Mesh(new THREE.BoxGeometry(26, 60, ARM_SPREAD + 24), mat(C.carriage));
      c.add(body);
      c.position.set(x * s, 0, -y * s);
      c.rotation.y = Math.atan2(y, x);
      this.carriageMeshes.push(c);
      this.root.add(c);
    }

    // the effector and the hotend (the nozzle tip at the group's origin)
    const eff = new THREE.Mesh(new THREE.CylinderGeometry(EFFECTOR_R + 8, EFFECTOR_R + 8, 10, 6), mat(C.effector));
    eff.position.y = JOINT_ABOVE;
    eff.rotation.y = Math.PI / 6;
    const hotend = new THREE.Mesh(new THREE.CylinderGeometry(9, 11, JOINT_ABOVE - 6, 24), mat(C.hotend, { metalness: 0.7, roughness: 0.3 }));
    hotend.position.y = (JOINT_ABOVE - 6) / 2 + 4;
    this.nozzleTip = mat(0xd9a441, { metalness: 0.8, roughness: 0.3, emissive: new THREE.Color(0xff5a1a), emissiveIntensity: 0 });
    const tip = new THREE.Mesh(new THREE.ConeGeometry(4, 6, 20), this.nozzleTip);
    tip.rotation.x = Math.PI;
    tip.position.y = 3;
    // the part-cooling fan on the effector
    const fanBox = new THREE.Mesh(new THREE.BoxGeometry(34, 34, 10), mat(C.effector));
    fanBox.position.set(0, JOINT_ABOVE + 26, 0);
    const blade = new THREE.Mesh(new THREE.BoxGeometry(28, 1.5, 4), mat(C.accent));
    const blade2 = blade.clone();
    blade2.rotation.y = Math.PI / 2;
    this.fanBlades.add(blade, blade2);
    this.fanBlades.rotation.x = Math.PI / 2;
    this.fanBlades.position.set(0, JOINT_ABOVE + 26, 5.5);
    this.head.add(eff, hotend, tip, fanBox, this.fanBlades);
    this.root.add(this.head);

    // the arms: a pair a tower, unit-length cylinders stretched each frame
    this.armMat = mat(C.arm, { metalness: 0.3, roughness: 0.5 });
    for (let i = 0; i < 6; i++) {
      const arm = new THREE.Mesh(new THREE.CylinderGeometry(3, 3, 1, 10), this.armMat);
      this.arms.push(arm);
      this.root.add(arm);
    }
    this.update([0, 0, g.endstopZ - 50, 0], 0);
  }

  update(pos: ArrayLike<number>, _dt: number, _printer?: unknown): void {
    const g = this.profile.delta!;
    this.head.position.set(pos[0], pos[2], -pos[1]);
    const h = carriages(g, pos);
    const up = new THREE.Vector3(0, 1, 0);
    for (let i = 0; i < 3; i++) {
      const [tx, ty] = this.towerXY[i];
      const ux = tx / g.radius, uy = ty / g.radius;   // the tower's direction
      const carriageY = h[i] + JOINT_ABOVE;
      this.carriageMeshes[i].position.y = carriageY;
      // the arm pair: side by side across the tower's direction
      for (let k = 0; k < 2; k++) {
        const side = (k ? 1 : -1) * ARM_SPREAD / 2;
        const sx = -uy * side, sy = ux * side;
        const a = new THREE.Vector3(tx + ux * EFFECTOR_R + sx, carriageY, -(ty + uy * EFFECTOR_R + sy));
        const b = new THREE.Vector3(pos[0] + ux * EFFECTOR_R + sx, pos[2] + JOINT_ABOVE, -(pos[1] + uy * EFFECTOR_R + sy));
        const arm = this.arms[i * 2 + k];
        const d = b.clone().sub(a);
        arm.position.copy(a).addScaledVector(d, 0.5);
        arm.scale.set(1, d.length(), 1);
        arm.quaternion.setFromUnitVectors(up, d.normalize());
      }
    }
  }
}
