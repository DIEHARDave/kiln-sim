// Pyodide for a build without public/ (the kilnos.org build): its core
// from the pyodide package and the wheels klippy loads (cffi, jinja2 and
// their dependencies) into <outDir>/pyodide/, served from the site itself.
// A wheel not in node_modules/pyodide (loadPackage in Node caches them
// there) is fetched from Pyodide's release on jsDelivr and checked against
// pyodide-lock.json's sha256.
//
// Copyright (C) 2026  Hunter Laux
// This file may be distributed under the terms of the GNU GPLv3 license.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Plugin } from 'vite';

const PKG = path.resolve(__dirname, 'node_modules/pyodide');
const CORE = ['pyodide.mjs', 'pyodide.asm.mjs', 'pyodide.asm.wasm', 'python_stdlib.zip', 'pyodide-lock.json'];
const WANT = ['cffi', 'jinja2']; // klipper.worker.ts's loadPackage

export function pyodideAssets(): Plugin {
  let outDir = 'dist';
  return {
    name: 'kiln-pyodide-assets',
    apply: 'build',
    configResolved(c) { outDir = path.resolve(c.root, c.build.outDir); },
    async closeBundle() {
      const dest = path.join(outDir, 'pyodide');
      fs.mkdirSync(dest, { recursive: true });
      for (const f of CORE) fs.copyFileSync(path.join(PKG, f), path.join(dest, f));
      const lock = JSON.parse(fs.readFileSync(path.join(PKG, 'pyodide-lock.json'), 'utf8'));
      const version = JSON.parse(fs.readFileSync(path.join(PKG, 'package.json'), 'utf8')).version;
      const need = new Set<string>();
      const add = (n: string) => {
        if (need.has(n)) return;
        need.add(n);
        for (const d of lock.packages[n].depends ?? []) add(d);
      };
      WANT.forEach(add);
      for (const n of need) {
        const { file_name: file, sha256 } = lock.packages[n];
        const local = path.join(PKG, file);
        let data: Buffer;
        if (fs.existsSync(local)) {
          data = fs.readFileSync(local);
        } else {
          const url = `https://cdn.jsdelivr.net/pyodide/v${version}/full/${file}`;
          const r = await fetch(url);
          if (!r.ok) throw new Error(`${url}: ${r.status}`);
          data = Buffer.from(await r.arrayBuffer());
        }
        const got = createHash('sha256').update(data).digest('hex');
        if (got !== sha256) throw new Error(`${file}: sha256 ${got}, pyodide-lock.json has ${sha256}`);
        fs.writeFileSync(path.join(dest, file), data);
      }
    },
  };
}
