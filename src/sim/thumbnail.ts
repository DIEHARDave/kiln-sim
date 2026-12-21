// Thumbnails for the sample prints, as slicers embed them in G-code
// ("; thumbnail begin WxH len" ... base64 PNG ... "; thumbnail end"): a
// shaded picture of the part in its filament's color, drawn here pixel by
// pixel and written as a small palette PNG (stored deflate blocks: no
// compressor needed, the file stays a few kB).
//
// Copyright (C) 2026  Hunter Laux
// This file may be distributed under the terms of the GNU GPLv3 license.

const SHADES = 63; // palette entries 0..62 dark to light, 63 transparent

/** A part's shading at a pixel: 0 (dark) .. 1 (light), or null (background) */
export type Shader = (u: number, v: number) => number | null;

/** The PNG of @p shade over a size x size square, filament @p rgb, as base64 */
export function thumbnailPng(size: number, rgb: [number, number, number], shade: Shader): string {
  const rows = new Uint8Array(size * (size + 1));
  for (let y = 0; y < size; y++) {
    rows[y * (size + 1)] = 0; // filter: none
    for (let x = 0; x < size; x++) {
      // 2x2 samples a pixel: smoother edges
      let sum = 0, hits = 0;
      for (const [dx, dy] of [[0.25, 0.25], [0.75, 0.25], [0.25, 0.75], [0.75, 0.75]]) {
        const s = shade((x + dx) / size, (y + dy) / size);
        if (s !== null) { sum += s; hits++; }
      }
      rows[y * (size + 1) + 1 + x] = hits < 2 ? SHADES : Math.round(Math.min(1, Math.max(0, sum / hits)) * (SHADES - 1));
    }
  }
  const plte = new Uint8Array(3 * (SHADES + 1));
  for (let i = 0; i < SHADES; i++) {
    const k = 0.3 + 0.85 * (i / (SHADES - 1)); // past 1: toward white
    for (let c = 0; c < 3; c++) plte[i * 3 + c] = Math.round(k <= 1 ? rgb[c] * k : rgb[c] + (255 - rgb[c]) * (k - 1) / 0.15 * 0.5);
  }
  const trns = new Uint8Array(SHADES + 1).fill(255);
  trns[SHADES] = 0;
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, size);
  dv.setUint32(4, size);
  ihdr.set([8, 3, 0, 0, 0], 8); // 8-bit, palette, deflate, no filter, no interlace
  const png = concat([
    new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr), chunk('PLTE', plte), chunk('tRNS', trns), chunk('IDAT', zlibStored(rows)), chunk('IEND', new Uint8Array()),
  ]);
  let bin = '';
  for (const b of png) bin += String.fromCharCode(b);
  return btoa(bin);
}

/** The G-code comment block of a thumbnail, as PrusaSlicer writes it */
export function thumbnailBlock(size: number, b64: string): string[] {
  const out = [`; thumbnail begin ${size}x${size} ${b64.length}`];
  for (let i = 0; i < b64.length; i += 78) out.push(`; ${b64.slice(i, i + 78)}`);
  out.push('; thumbnail end', ';');
  return out;
}

// ---- shapes

const ISO = { cos: Math.cos(Math.PI / 6), sin: Math.sin(Math.PI / 6) };

/** A box seen from above at an angle: three lit faces */
export function boxShader(w: number, d: number, h: number): Shader {
  const raw = (x: number, y: number, z: number): [number, number] => [(x - y) * ISO.cos, (x + y) * ISO.sin - z];
  const corners = [0, w].flatMap((x) => [0, d].flatMap((y) => [0, h].map((z) => raw(x, y, z))));
  const [minU, maxU] = [Math.min(...corners.map((c) => c[0])), Math.max(...corners.map((c) => c[0]))];
  const [minV, maxV] = [Math.min(...corners.map((c) => c[1])), Math.max(...corners.map((c) => c[1]))];
  const s = 0.8 / Math.max(maxU - minU, maxV - minV);
  const ou = 0.5 - ((minU + maxU) / 2) * s, ov = 0.5 - ((minV + maxV) / 2) * s;
  const p = (x: number, y: number, z: number): [number, number] => { const [u, v] = raw(x, y, z); return [ou + u * s, ov + v * s]; };
  const top = [p(0, 0, h), p(w, 0, h), p(w, d, h), p(0, d, h)];
  const left = [p(0, d, 0), p(w, d, 0), p(w, d, h), p(0, d, h)];
  const right = [p(w, 0, 0), p(w, d, 0), p(w, d, h), p(w, 0, h)];
  return (u, v) => {
    if (inside(top, u, v)) return 0.95 - 0.12 * edge(top, u, v);
    if (inside(left, u, v)) return 0.62 - 0.12 * edge(left, u, v);
    if (inside(right, u, v)) return 0.4 - 0.12 * edge(right, u, v);
    return null;
  };
}

/** A round part, its radius over its height (0 at the base .. 1 at the top) */
export function vaseShader(radius: (t: number) => number, height: number): Shader {
  let rmax = 0;
  for (let t = 0; t <= 1; t += 0.01) rmax = Math.max(rmax, radius(t));
  const s = 0.8 / Math.max(2 * rmax, height + rmax * 0.6);
  const base = 0.5 + ((height + rmax * 0.6) * s) / 2 - rmax * 0.3 * s;
  return (u, v) => {
    const x = (u - 0.5) / s;
    const zTop = (base - v) / s; // height at this pixel, before the ellipse
    // the open top: an ellipse at height (the inside, darker)
    const rt = radius(1);
    const ey = (zTop - height) / (rt * 0.3);
    if (Math.abs(x) < rt && ey * ey + (x / rt) ** 2 < 1) return 0.25 + 0.2 * (x / rt + 1) / 2;
    // the wall: |x| inside the radius at its height, the base ellipse below
    for (const z of [zTop, zTop + Math.sqrt(Math.max(0, 1 - (x / Math.max(0.01, radius(0))) ** 2)) * radius(0) * 0.3]) {
      if (z < 0 || z > height) continue;
      const r = radius(z / height);
      if (Math.abs(x) <= r) {
        const n = x / r; // -1 .. 1 across the wall: lit from the left
        return 0.25 + 0.7 * Math.max(0, Math.cos((n + 0.35) * Math.PI / 2.2));
      }
    }
    return null;
  };
}

function inside(poly: [number, number][], u: number, v: number): boolean {
  let c = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if ((yi > v) !== (yj > v) && u < ((xj - xi) * (v - yi)) / (yj - yi) + xi) c = !c;
  }
  return c;
}

/** 1 near the polygon's edge, 0 inside: a thin dark outline */
function edge(poly: [number, number][], u: number, v: number): number {
  let best = Infinity;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [ax, ay] = poly[j], [bx, by] = poly[i];
    const t = Math.max(0, Math.min(1, ((u - ax) * (bx - ax) + (v - ay) * (by - ay)) / ((bx - ax) ** 2 + (by - ay) ** 2)));
    best = Math.min(best, Math.hypot(u - ax - t * (bx - ax), v - ay - t * (by - ay)));
  }
  return best < 0.012 ? 1 : 0;
}

// ---- PNG pieces

const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of data) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

/** zlib around stored (uncompressed) deflate blocks */
function zlibStored(data: Uint8Array): Uint8Array {
  const blocks: Uint8Array[] = [new Uint8Array([0x78, 0x01])];
  for (let at = 0; at < data.length || at === 0; at += 65535) {
    const part = data.subarray(at, Math.min(data.length, at + 65535));
    const head = new Uint8Array(5);
    head[0] = at + 65535 >= data.length ? 1 : 0;
    head[1] = part.length & 0xff;
    head[2] = part.length >> 8;
    head[3] = ~part.length & 0xff;
    head[4] = (~part.length >> 8) & 0xff;
    blocks.push(head, part);
    if (!data.length) break;
  }
  let a = 1, b = 0;
  for (const x of data) { a = (a + x) % 65521; b = (b + a) % 65521; }
  const adler = new Uint8Array(4);
  new DataView(adler.buffer).setUint32(0, ((b << 16) | a) >>> 0);
  blocks.push(adler);
  return concat(blocks);
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}
