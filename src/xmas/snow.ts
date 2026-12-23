// Christmas week in the 3D view: snow falling around the printer (none
// inside it), a snowy floor, snow on its top edges, and a string of lights.
//
// Copyright (C) 2026  Hunter Laux
// This file may be distributed under the terms of the GNU GPLv3 license.

import * as THREE from 'three';

const FLAKES = 900;
const BULBS = [0xe53935, 0x43a047, 0xffb300, 0x1e88e5];

/** Opaque in the middle, nothing at the rim (an alpha map reads green) */
function fade(): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = c.height = 128;
  const g = c.getContext('2d')!;
  const grad = g.createRadialGradient(64, 64, 20, 64, 64, 64);
  grad.addColorStop(0, '#fff');
  grad.addColorStop(1, '#000');
  g.fillStyle = grad;
  g.fillRect(0, 0, 128, 128);
  return new THREE.CanvasTexture(c);
}

/**
 * Where the lights hang: around what reaches the printer's top (not the
 * spools at its side), at the height of its widest piece (the frame, not
 * a motor standing on it)
 */
function topOf(printer: THREE.Object3D, all: THREE.Box3): THREE.Box3 {
  const near = all.max.y - (all.max.y - all.min.y) * 0.07;
  const top = new THREE.Box3();
  let widest = 0;
  let y = all.max.y;
  printer.traverse((o) => {
    if (!(o as THREE.Mesh).isMesh || !(o as THREE.Mesh).geometry) return;
    const one = new THREE.Box3().setFromObject(o);
    if (one.isEmpty() || one.max.y < near) return;
    top.union(one);
    const wide = Math.max(one.max.x - one.min.x, one.max.z - one.min.z);
    if (wide > widest + 1 || (wide > widest - 1 && one.max.y > y)) { widest = Math.max(widest, wide); y = one.max.y; }
  });
  if (top.isEmpty()) return all;
  top.max.y = y;
  return top;
}

export class Christmas {
  readonly root = new THREE.Group();
  private flakes: { x: number; y: number; z: number; v: number; sway: number; phase: number }[] = [];
  private points: THREE.Points;
  private bulbs: THREE.MeshBasicMaterial[] = [];
  private t = 0;
  private top: number;
  private floor: number;

  private box: THREE.Box3;

  /** printer: its model. still: no motion (prefers-reduced-motion) */
  constructor(printer: THREE.Object3D, private still: boolean) {
    printer.updateMatrixWorld(true);
    const box = (this.box = new THREE.Box3().setFromObject(printer));
    const size = box.getSize(new THREE.Vector3());
    const mid = box.getCenter(new THREE.Vector3());
    const reach = Math.max(size.x, size.z) * 1.6;
    this.floor = box.min.y;
    this.top = box.max.y + size.y * 0.5;
    // the snowy floor, fading out into the dark
    const ground = new THREE.Mesh(
      new THREE.CircleGeometry(reach, 64),
      new THREE.MeshStandardMaterial({ color: 0xe8eef5, roughness: 1, metalness: 0, transparent: true, depthWrite: false, alphaMap: fade() }),
    );
    ground.renderOrder = -1;
    ground.rotation.x = -Math.PI / 2;
    ground.position.set(mid.x, this.floor - 2, mid.z);
    this.root.add(ground);
    // the flakes, one round soft picture for all
    const c = document.createElement('canvas');
    c.width = c.height = 32;
    const g = c.getContext('2d')!;
    const grad = g.createRadialGradient(16, 16, 0, 16, 16, 16);
    grad.addColorStop(0, 'rgba(255,255,255,1)');
    grad.addColorStop(0.5, 'rgba(255,255,255,0.8)');
    grad.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = grad;
    g.fillRect(0, 0, 32, 32);
    for (let i = 0; i < FLAKES; i++) {
      const a = Math.random() * Math.PI * 2;
      const r = Math.sqrt(Math.random()) * reach;
      this.flakes.push({
        x: mid.x + Math.cos(a) * r, z: mid.z + Math.sin(a) * r,
        y: this.floor + Math.random() * (this.top - this.floor),
        v: 45 + Math.random() * 55, sway: 4 + Math.random() * 10, phase: Math.random() * 6.28,
      });
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(FLAKES * 3), 3));
    this.points = new THREE.Points(geo, new THREE.PointsMaterial({
      map: new THREE.CanvasTexture(c), size: 9, transparent: true, depthWrite: false, opacity: 0.9,
    }));
    this.points.frustumCulled = false;
    this.root.add(this.points);
    this.lights(topOf(printer, box));
    this.place();
  }

  // A string of lights along the printer's upper edges, sagging between hooks
  private lights(b: THREE.Box3): void {
    const y = b.max.y + 4;
    const corners = [[b.min.x, b.max.z], [b.max.x, b.max.z], [b.max.x, b.min.z], [b.min.x, b.min.z], [b.min.x, b.max.z]];
    const path: THREE.Vector3[] = [];
    for (let i = 0; i < 4; i++) {
      const [x0, z0] = corners[i];
      const [x1, z1] = corners[i + 1];
      const spans = Math.max(2, Math.round(Math.hypot(x1 - x0, z1 - z0) / 110));
      const n = spans * 8;
      for (let k = 0; k < n; k++) {
        const f = k / n;
        const s = (f * spans) % 1;
        path.push(new THREE.Vector3(x0 + (x1 - x0) * f, y - 26 * 4 * s * (1 - s), z0 + (z1 - z0) * f));
      }
    }
    path.push(path[0].clone());
    this.root.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(path), new THREE.LineBasicMaterial({ color: 0x1b3a24 })));
    this.bulbs = BULBS.map((color) => new THREE.MeshBasicMaterial({ color }));
    const ball = new THREE.SphereGeometry(5, 10, 8);
    path.forEach((p, i) => {
      if (i % 2 || i === path.length - 1) return;
      const m = new THREE.Mesh(ball, this.bulbs[(i / 2) % this.bulbs.length]);
      m.position.copy(p);
      m.position.y -= 5;
      this.root.add(m);
    });
  }

  private inside(x: number, z: number): boolean {
    const b = this.box;
    return x > b.min.x - 6 && x < b.max.x + 6 && z > b.min.z - 6 && z < b.max.z + 6;
  }

  private place(): void {
    const pos = this.points.geometry.getAttribute('position') as THREE.BufferAttribute;
    this.flakes.forEach((f, i) => {
      const x = f.x + Math.sin(this.t * 0.8 + f.phase) * f.sway;
      const z = f.z + Math.cos(this.t * 0.6 + f.phase) * f.sway;
      // over the printer the snow ends on its top
      if (f.y < (this.inside(x, z) ? this.box.max.y : this.floor)) f.y = this.still ? this.box.max.y + Math.random() * (this.top - this.box.max.y) : this.top;
      pos.setXYZ(i, x, f.y, z);
    });
    pos.needsUpdate = true;
  }

  update(dt: number): void {
    if (this.still) return;
    this.t += dt;
    for (const f of this.flakes) f.y -= f.v * dt;
    this.place();
    // the colors take turns
    this.bulbs.forEach((m, i) => {
      const on = 0.35 + 0.65 * Math.max(0, Math.sin(this.t * 2.2 + (i * Math.PI) / 2));
      m.color.setHex(BULBS[i]).multiplyScalar(on);
    });
  }

  dispose(): void {
    this.root.traverse((o) => {
      const m = o as THREE.Mesh;
      m.geometry?.dispose();
      if (m.material) for (const x of [m.material].flat() as THREE.MeshStandardMaterial[]) {
        x.map?.dispose();
        x.alphaMap?.dispose();
        x.dispose();
      }
    });
  }
}
