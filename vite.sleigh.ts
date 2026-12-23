// The Christmas game's files at <base>sleigh/ (sleigh/README.md): our page
// and its WebAssembly build from this repository, its data file, sound code
// and licenses from kilnos-labs/kiln-sleigh at the commit sleigh/SOURCE
// names, checked against the sha256 there and kept in node_modules/.cache.
// For the dev server and for the site's build. A page of its own, never
// part of the simulator's bundle: the game is GPL-2.0.
//
// Copyright (C) 2026  Hunter Laux
// This file may be distributed under the terms of the GNU GPLv3 license.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Plugin } from 'vite';

const DIR = path.resolve(__dirname, 'sleigh');
const CACHE = path.resolve(__dirname, 'node_modules/.cache/kiln-sleigh');
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.wasm': 'application/wasm', '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8',
};
const OURS: Record<string, string> = {
  'index.html': 'page/index.html', 'player.js': 'page/player.js',
  'sleigh.mjs': 'dist/sleigh.mjs', 'sleigh.wasm': 'dist/sleigh.wasm', 'BUILD.txt': 'dist/BUILD.txt',
};

/** sleigh/SOURCE: the commit, and each served file's path and sha256 */
function source(): { commit: string; files: Map<string, { from: string; sha256: string }> } {
  const files = new Map<string, { from: string; sha256: string }>();
  let commit = '';
  for (const l of fs.readFileSync(path.join(DIR, 'SOURCE'), 'utf8').split('\n')) {
    const [what, a, b] = l.split(/\s+/);
    if (what === 'commit') commit = a;
    else if (what === 'file') files.set(path.posix.basename(a), { from: a, sha256: b });
  }
  return { commit, files };
}

async function bytes(name: string): Promise<Buffer | null> {
  if (name in OURS) return fs.readFileSync(path.join(DIR, OURS[name]));
  const { commit, files } = source();
  const f = files.get(name);
  if (!f) return null;
  const good = (d: Buffer) => createHash('sha256').update(d).digest('hex') === f.sha256;
  const local = path.join(CACHE, f.sha256);
  if (fs.existsSync(local)) {
    const d = fs.readFileSync(local);
    if (good(d)) return d;
  }
  const url = `https://raw.githubusercontent.com/kilnos-labs/kiln-sleigh/${commit}/${f.from}`;
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url}: ${r.status}`);
  const d = Buffer.from(await r.arrayBuffer());
  if (!good(d)) throw new Error(`${url}: not the sha256 in sleigh/SOURCE`);
  fs.mkdirSync(CACHE, { recursive: true });
  fs.writeFileSync(local, d);
  return d;
}

export function sleigh(): Plugin {
  let outDir = 'dist';
  let build = false;
  return {
    name: 'kiln-sleigh',
    configResolved(c) { outDir = path.resolve(c.root, c.build.outDir); build = c.command === 'build'; },
    configureServer(server) {
      const base = `${server.config.base.replace(/\/?$/, '/')}sleigh/`;
      server.middlewares.use(async (req, res, next) => {
        const url = (req.url ?? '').split('?')[0];
        if (!url.startsWith(base)) return next();
        const name = url.slice(base.length) || 'index.html';
        try {
          const d = await bytes(name);
          if (!d) return next();
          for (const [k, v] of Object.entries(server.config.server.headers ?? {})) res.setHeader(k, v as string);
          res.setHeader('Content-Type', TYPES[path.extname(name)] ?? 'application/octet-stream');
          res.end(d);
        } catch (e) {
          res.statusCode = 502;
          res.end(String(e));
        }
      });
    },
    async closeBundle() {
      if (!build) return;
      const dest = path.join(outDir, 'sleigh');
      fs.mkdirSync(dest, { recursive: true });
      for (const n of [...Object.keys(OURS), ...source().files.keys()]) fs.writeFileSync(path.join(dest, n), (await bytes(n))!);
    },
  };
}
