// A Moonraker for the page's HelixScreen, in the Klipper engine's worker:
// its JSON-RPC (the WebSocket API) answered from klippy's own API server
// (printer.*: klippyhost.js api(), webhooks endpoints) and, for Moonraker's
// own components, from the sim (files in Pyodide's file system, an
// in-memory database, temperature and G-code stores, a machine with
// simulated network interfaces). Methods it doesn't know get Moonraker's
// "Method not found" error, never silence (HelixScreen's discovery waits
// on each reply).
//
// Copyright (C) 2026  Hunter Laux
// This file may be distributed under the terms of the GNU GPLv3 license.

import { MoonStore, ROOTS, type Json, type StoreClient } from './moonstore.ts';

type Rpc = { jsonrpc?: string; id?: number | string; method: string; params?: Json };

const VERSION = 'v0.9.3-kiln-sim';

class RpcError extends Error {
  code: number;
  constructor(code: number, message: string) { super(message); this.code = code; }
}
/** The store's errors ({code}) as RpcErrors */
const rethrow = (e: unknown): never => {
  const code = (e as { code?: number }).code;
  throw new RpcError(typeof code === 'number' ? code : 400, (e as Error).message);
};

export class MoonShim implements StoreClient {
  private subscribed: Json | null = null; // the objects HelixScreen subscribed to
  private store: MoonStore;
  private send: (text: string) => void;
  private tag: string;
  private connId: number;
  private static nextConn = 1;
  /**
   * @param send  each JSON-RPC message for this client (responses and
   *   notifications), as text
   * @param tag  this client's name in klippy's subscription messages (one
   *   API connection serves every client)
   */
  constructor(store: MoonStore, send: (text: string) => void, tag = 'moon') {
    this.store = store;
    this.send = send;
    this.tag = tag;
    this.connId = MoonShim.nextConn++;
    store.clients.add(this);
  }

  /** The client is gone */
  close(): void { this.store.clients.delete(this); }

  private get fs() {
    const fs = this.store.host.fs;
    if (!fs) throw new RpcError(503, 'Klippy Disconnected');
    return fs;
  }
  private get state() { return this.store.state; }

  /** One message from HelixScreen (JSON-RPC 2.0 text) */
  async handle(text: string): Promise<void> {
    let req: Rpc;
    try { req = JSON.parse(text); } catch { return; }
    try {
      const result = await this.call(req.method, req.params ?? {});
      if (req.id !== undefined) this.reply({ jsonrpc: '2.0', id: req.id, result });
    } catch (e) {
      const code = e instanceof RpcError ? e.code : 400;
      if (req.id !== undefined) this.reply({ jsonrpc: '2.0', id: req.id, error: { code, message: (e as Error).message } });
    }
  }

  /** klippy is (back) up: this client's objects again (StoreClient) */
  klippyReady(): void { void this.resubscribe(); }

  /** klippy's messages for this client's subscription */
  klippyPush(msg: Json): boolean {
    const params = msg.params as Json | undefined;
    if (msg.method !== `${this.tag}_status` || !params) return false;
    this.notify('notify_status_update', [params.status, params.eventtime]);
    return true;
  }

  private reply(m: Json) { this.send(JSON.stringify(m)); }
  notify(method: string, params?: unknown[]): void {
    this.reply(params ? { jsonrpc: '2.0', method, params } : { jsonrpc: '2.0', method });
  }
  private klippy(method: string, params: Json = {}) {
    if (this.state === 'startup' && method !== 'info') return Promise.reject(new RpcError(503, 'Klippy Disconnected'));
    return this.store.host.api(method, params);
  }

  private async resubscribe() {
    if (!this.subscribed) return;
    await this.store.host.api('objects/subscribe', { objects: this.subscribed, response_template: { method: `${this.tag}_status` } }).catch(() => null);
  }

  private path(root: string, rel = ''): string {
    const base = ROOTS[root];
    if (!base) throw new RpcError(400, `Invalid root path (${root})`);
    const clean = rel.replace(/^\/+/, '');
    if (clean.split('/').includes('..')) throw new RpcError(403, 'Access outside the root');
    return clean ? `${base}/${clean}` : base;
  }

  private splitPath(p: string): [string, string] {
    const clean = String(p ?? '').replace(/^\/+/, '');
    const i = clean.indexOf('/');
    return i < 0 ? [clean, ''] : [clean.slice(0, i), clean.slice(i + 1)];
  }

  private listDir(abs: string): { dirs: Json[]; files: Json[] } {
    const fs = this.fs;
    const dirs: Json[] = [], files: Json[] = [];
    let names: string[] = [];
    try { names = fs.readdir(abs).filter((n) => n !== '.' && n !== '..'); } catch { /* no directory yet */ }
    for (const n of names) {
      const st = fs.stat(`${abs}/${n}`);
      const modified = (st.mtime instanceof Date ? st.mtime.getTime() : Number(st.mtime)) / 1000;
      const entry = { modified, size: st.size, permissions: 'rw' };
      if ((st.mode & 0o170000) === 0o040000) dirs.push({ dirname: n, ...entry });
      else files.push({ filename: n, ...entry });
    }
    return { dirs, files };
  }

  private walk(root: string, abs: string, rel: string, out: Json[]) {
    const { dirs, files } = this.listDir(abs);
    for (const f of files) out.push({ path: rel ? `${rel}/${f.filename}` : f.filename, modified: f.modified, size: f.size, permissions: 'rw' });
    for (const d of dirs) this.walk(root, `${abs}/${d.dirname}`, rel ? `${rel}/${d.dirname}` : String(d.dirname), out);
  }

  /**
   * One HTTP request to Moonraker's REST API (HelixScreen's REST lane, file
   * transfers, thumbnails: wasm/wasm_http.cpp): a path names the JSON-RPC
   * method it stands for (/printer/objects/query is printer.objects.query),
   * the query string and a JSON body its parameters; /server/files/<root>/...
   * is the file itself. Answers as Moonraker: {"result": ...} or an error
   * with an HTTP status.
   */
  async rest(method: string, url: string, contentType: string, body: Uint8Array): Promise<{ status: number; type: string; body: Uint8Array }> {
    const enc = new TextEncoder();
    const json = (status: number, v: unknown) => ({ status, type: 'application/json', body: enc.encode(JSON.stringify(v)) });
    const u = new URL(url, 'http://127.0.0.1:7125');
    const parts = u.pathname.split('/').filter(Boolean).map(decodeURIComponent);
    const verb = method.toUpperCase();
    try {
      // the files themselves
      if (parts[0] === 'server' && parts[1] === 'files' && parts[2] && parts[2] in ROOTS && parts.length > 3) {
        const abs = this.path(parts[2], parts.slice(3).join('/'));
        if (verb === 'GET') {
          let data: Uint8Array;
          try { data = this.fs.readFile(abs); } catch { throw new RpcError(404, `File not found: ${parts.slice(2).join('/')}`); }
          return { status: 200, type: guessType(abs), body: data };
        }
        if (verb === 'DELETE') return json(200, { result: await this.call('server.files.delete_file', { path: parts.slice(2).join('/') }) });
      }
      if (verb === 'POST' && u.pathname === '/server/files/upload') return json(201, { result: this.upload(contentType, body) });

      const params: Json = {};
      const special = REST_METHODS[`${verb} ${u.pathname}`];
      let rpc = special ?? parts.join('.');
      if (rpc === 'printer.objects.query' || rpc === 'printer.objects.subscribe') {
        // ?extruder=temperature,target&toolhead
        const objects: Json = {};
        for (const [k, v] of u.searchParams) objects[k] = v ? v.split(',') : null;
        params.objects = objects;
      } else {
        for (const [k, v] of u.searchParams) params[k] = v;
      }
      if (body.length && contentType.includes('json')) Object.assign(params, JSON.parse(new TextDecoder().decode(body)));
      if (!special && verb === 'DELETE') rpc = rpc.replace(/\.([a-z_]+)$/, '.delete_$1');
      return json(200, { result: await this.call(rpc, params) });
    } catch (e) {
      const code = e instanceof RpcError ? e.code : 400;
      const status = code === -32601 ? 404 : code >= 400 && code < 600 ? code : 400;
      return json(status, { error: { code: status, message: (e as Error).message } });
    }
  }

  /** A multipart upload (POST /server/files/upload: root, path, file) */
  private upload(contentType: string, body: Uint8Array): Json {
    const boundary = /boundary=(?:"([^"]+)"|([^;]+))/.exec(contentType);
    if (!boundary) throw new RpcError(400, 'No multipart boundary');
    const fields = parseMultipart(body, boundary[1] ?? boundary[2]);
    const file = fields.find((f) => f.name === 'file' && f.filename);
    if (!file) throw new RpcError(400, 'No file in the upload');
    const root = fields.find((f) => f.name === 'root')?.text ?? 'gcodes';
    const dir = (fields.find((f) => f.name === 'path')?.text ?? '').replace(/^\/+|\/+$/g, '');
    const rel = dir ? `${dir}/${file.filename}` : file.filename!;
    const abs = this.path(root, rel);
    this.fs.mkdirTree(abs.slice(0, abs.lastIndexOf('/')));
    this.fs.writeFile(abs, file.data);
    const item = { path: rel, root, size: file.data.length, modified: Date.now() / 1000, permissions: 'rw' };
    this.store.broadcast('notify_filelist_changed', [{ action: 'create_file', item }]);
    return { item, action: 'create_file' };
  }

  private filelist(action: string, item: Json, source?: Json) {
    this.store.broadcast('notify_filelist_changed', [source ? { action, item, source_item: source } : { action, item }]);
  }

  private async call(method: string, p: Json): Promise<unknown> {
    const store = this.store;
    switch (method) {
      // The connection and the server
      case 'server.connection.identify':
        return { connection_id: this.connId };
      case 'server.info':
        return {
          klippy_connected: this.state !== 'startup', klippy_state: this.state,
          components: ['klippy_connection', 'application', 'websockets', 'database', 'file_manager', 'machine',
                       'data_store', 'history', 'job_state', 'proc_stats', 'job_queue', 'update_manager', 'webcam',
                       'power', 'announcements', 'kiln_os', 'spoolman'],
          failed_components: [], registered_directories: Object.keys(ROOTS), warnings: [],
          websocket_count: store.clients.size, moonraker_version: VERSION, missing_klippy_requirements: [],
          api_version: [1, 5, 0], api_version_string: '1.5.0',
        };
      case 'server.config':
        return { config: { server: { host: '0.0.0.0', port: 7125 }, file_manager: {}, history: {} }, orig: {}, files: [] };
      case 'server.restart':
        // answered, then every client is dropped and reconnects (Moonraker restarting)
        setTimeout(() => store.host.hostEvent?.('moonraker'), 300);
        return 'ok';
      case 'server.temperature_store': {
        store.seedTemps();
        const out: Json = {};
        for (const [k, v] of store.temps) out[k] = p.include_monitors === false ? { temperatures: v.temperatures } : v;
        return out;
      }
      case 'server.gcode_store': {
        const n = Number(p.count ?? 100);
        return { gcode_store: store.gcodeStore.slice(-n) };
      }
      case 'server.announcements.list':
        return { entries: [], feeds: [] };

      // klippy
      case 'printer.info': {
        if (this.state === 'startup') return { state: 'startup', state_message: 'Klippy is starting', hostname: 'kiln-sim', software_version: 'kiln-sim', cpu_info: 'Pyodide' };
        const r = await store.host.api('info', {});
        return { hostname: 'kiln-sim', ...r };
      }
      case 'printer.objects.list':
        return this.klippy('objects/list');
      case 'printer.objects.query':
        return this.klippy('objects/query', { objects: p.objects ?? {} });
      case 'printer.objects.subscribe': {
        this.subscribed = (p.objects as Json) ?? {};
        const r = await this.klippy('objects/subscribe', { objects: this.subscribed, response_template: { method: `${this.tag}_status` } });
        return { eventtime: r.eventtime, status: r.status ?? {} };
      }
      case 'printer.gcode.script':
        store.logGcode(String(p.script), 'command');
        await this.klippy('gcode/script', { script: p.script });
        return 'ok';
      case 'printer.gcode.help':
        return this.klippy('gcode/help');
      case 'printer.emergency_stop':
        await store.host.api('emergency_stop', {});
        return 'ok';
      case 'printer.restart':
        await this.klippy('gcode/restart');
        return 'ok';
      case 'printer.firmware_restart':
        await store.host.api('gcode/firmware_restart', {});
        return 'ok';
      case 'printer.print.start':
        if (store.printing) throw new RpcError(400, 'Printer is busy');
        await this.klippy('gcode/script', { script: `SDCARD_PRINT_FILE FILENAME="${String(p.filename).replace(/"/g, '')}"` });
        return 'ok';
      case 'printer.print.pause':
        await this.klippy('gcode/script', { script: 'PAUSE' });
        return 'ok';
      case 'printer.print.resume':
        await this.klippy('gcode/script', { script: 'RESUME' });
        return 'ok';
      case 'printer.print.cancel':
        await this.klippy('gcode/script', { script: 'CANCEL_PRINT' });
        return 'ok';

      // Files
      case 'server.files.roots':
        return Object.entries(ROOTS).map(([name, path]) => ({ name, path, permissions: name === 'logs' ? 'r' : 'rw' }));
      case 'server.files.list': {
        const root = String(p.root ?? 'gcodes');
        const out: Json[] = [];
        this.walk(root, this.path(root), '', out);
        return out.filter((f) => !String(f.path).split('/').some((s) => s.startsWith('.')));
      }
      case 'server.files.get_directory': {
        const [root, rel] = this.splitPath(String(p.path ?? 'gcodes'));
        const { dirs, files } = this.listDir(this.path(root, rel));
        return {
          dirs: dirs.filter((d) => !String(d.dirname).startsWith('.')), files,
          disk_usage: store.diskUsage(), root_info: { name: root, permissions: root === 'logs' ? 'r' : 'rw' },
        };
      }
      case 'server.files.metadata':
      case 'server.files.metascan': {
        const meta = store.metadataFor(String(p.filename ?? ''));
        if (!meta) throw new RpcError(404, `Metadata not available for <${p.filename}>`);
        return meta;
      }
      case 'server.files.delete_file': {
        const [root, rel] = this.splitPath(String(p.path));
        this.fs.unlink(this.path(root, rel));
        this.filelist('delete_file', { root, path: rel });
        return { item: { root, path: rel }, action: 'delete_file' };
      }
      case 'server.files.post_directory': {
        const [root, rel] = this.splitPath(String(p.path));
        this.fs.mkdirTree(this.path(root, rel));
        this.filelist('create_dir', { root, path: rel });
        return { item: { root, path: rel }, action: 'create_dir' };
      }
      case 'server.files.delete_directory': {
        const [root, rel] = this.splitPath(String(p.path));
        this.fs.rmdir(this.path(root, rel));
        this.filelist('delete_dir', { root, path: rel });
        return { item: { root, path: rel }, action: 'delete_dir' };
      }
      case 'server.files.move': {
        const [sr, sp] = this.splitPath(String(p.source));
        const [dr, dp] = this.splitPath(String(p.dest));
        this.fs.rename(this.path(sr, sp), this.path(dr, dp));
        this.filelist('move_file', { root: dr, path: dp }, { root: sr, path: sp });
        return { item: { root: dr, path: dp }, source_item: { root: sr, path: sp }, action: 'move_file' };
      }
      case 'server.files.copy': {
        const [sr, sp] = this.splitPath(String(p.source));
        const [dr, dp] = this.splitPath(String(p.dest));
        let data: Uint8Array;
        try { data = this.fs.readFile(this.path(sr, sp)); } catch { throw new RpcError(404, `File ${p.source} does not exist`); }
        const abs = this.path(dr, dp);
        this.fs.mkdirTree(abs.slice(0, abs.lastIndexOf('/')));
        this.fs.writeFile(abs, data);
        const item = { root: dr, path: dp, size: data.length, modified: Date.now() / 1000, permissions: 'rw' };
        this.filelist('create_file', item);
        return { item, action: 'create_file' };
      }

      // Moonraker's database (this page's run only)
      case 'server.database.list':
        return { namespaces: [...store.db.keys()] };
      case 'server.database.get_item': {
        const ns = String(p.namespace), key = p.key === undefined ? undefined : String(p.key);
        const m = store.db.get(ns);
        if (key === undefined) {
          if (!m) throw new RpcError(404, `Namespace '${ns}' not found`);
          return { namespace: ns, key: null, value: Object.fromEntries(m) };
        }
        if (!m || !m.has(key)) throw new RpcError(404, `Key '${key}' in namespace '${ns}' not found`);
        return { namespace: ns, key, value: m.get(key) };
      }
      case 'server.database.post_item': {
        const ns = String(p.namespace), key = String(p.key);
        if (!store.db.has(ns)) store.db.set(ns, new Map());
        store.db.get(ns)!.set(key, p.value);
        return { namespace: ns, key, value: p.value };
      }
      case 'server.database.delete_item': {
        const ns = String(p.namespace), key = String(p.key);
        const value = store.db.get(ns)?.get(key);
        if (!store.db.get(ns)?.delete(key)) throw new RpcError(404, `Key '${key}' in namespace '${ns}' not found`);
        return { namespace: ns, key, value };
      }

      // History (print_stats, MoonStore)
      case 'server.history.list':
        return store.historyList(p);
      case 'server.history.totals':
        return store.historyTotals();
      case 'server.history.get_job': {
        const job = store.history.find((j) => j.job_id === String(p.uid));
        if (!job) throw new RpcError(404, `Invalid job uid: ${p.uid}`);
        return { job: store.withFileMetadata(job) };
      }
      case 'server.history.delete_job': {
        const all = p.all === true || p.all === 'true';
        const gone = all ? store.history.filter((j) => j.status !== 'in_progress') : store.history.filter((j) => j.job_id === String(p.uid));
        if (!gone.length && !all) throw new RpcError(404, `Invalid job uid: ${p.uid}`);
        for (const j of gone) store.history.splice(store.history.indexOf(j), 1);
        for (const j of gone) store.broadcast('notify_history_changed', [{ action: 'deleted', job: j }]);
        return { deleted_jobs: gone.map((j) => j.job_id) };
      }

      // The job queue
      case 'server.job_queue.status':
        return store.queueStatus();
      case 'server.job_queue.post_job': {
        const names = Array.isArray(p.filenames) ? p.filenames.map(String) : String(p.filenames ?? '').split(',').filter(Boolean);
        if (!names.length) throw new RpcError(400, 'No filenames');
        if (p.reset === true) store.queue.jobs.length = 0;
        store.queueAdd(names);
        if (!store.printing) store.queueNext(500);
        return store.queueStatus();
      }
      case 'server.job_queue.delete_job': {
        const all = p.all === true || p.all === 'true';
        const ids = Array.isArray(p.job_ids) ? p.job_ids.map(String) : String(p.job_ids ?? '').split(',').filter(Boolean);
        const keep = all ? [] : store.queue.jobs.filter((j) => !ids.includes(j.job_id));
        store.queue.jobs.splice(0, store.queue.jobs.length, ...keep);
        store.queueChanged('jobs_removed');
        return store.queueStatus();
      }
      case 'server.job_queue.pause':
        store.setQueueState('paused');
        return store.queueStatus();
      case 'server.job_queue.start':
        store.setQueueState('ready');
        if (!store.printing) store.queueNext(500);
        return store.queueStatus();
      case 'server.job_queue.jump': {
        const i = store.queue.jobs.findIndex((j) => j.job_id === String(p.job_id));
        if (i < 0) throw new RpcError(404, `Invalid job id: ${p.job_id}`);
        store.queue.jobs.unshift(...store.queue.jobs.splice(i, 1));
        store.queueChanged('jobs_updated');
        return store.queueStatus();
      }

      // Power devices
      case 'machine.device_power.devices':
        return { devices: [...store.power.values()].map((d) => ({ ...d })) };
      case 'machine.device_power.get_device':
      case 'machine.device_power.status': {
        const names = p.device ? [String(p.device)] : Object.keys(p).length ? Object.keys(p) : [...store.power.keys()];
        const out: Json = {};
        for (const n of names) {
          const d = store.power.get(n);
          if (!d) throw new RpcError(404, `No valid power device named ${n}`);
          out[n] = d.status;
        }
        return out;
      }
      case 'machine.device_power.post_device':
        try { return store.setPower(String(p.device), String(p.action)); } catch (e) { return rethrow(e); }
      case 'machine.device_power.on':
      case 'machine.device_power.off': {
        const action = method.endsWith('.on') ? 'on' : 'off';
        const out: Json = {};
        try { for (const n of Object.keys(p)) Object.assign(out, store.setPower(n, action)); } catch (e) { return rethrow(e); }
        return out;
      }

      // The machine: the simulated printer's host
      case 'machine.system_info':
        return { system_info: SYSTEM_INFO };
      case 'machine.proc_stats':
        return store.procStats();
      case 'machine.services.restart':
      case 'machine.services.start':
      case 'machine.services.stop': {
        const service = String(p.service ?? '');
        if (service === 'klipper') await store.host.api('gcode/firmware_restart', {});
        else if (service === 'moonraker') setTimeout(() => store.host.hostEvent?.('moonraker'), 300);
        else throw new RpcError(400, `Invalid argument for 'service': ${service}`);
        return 'ok';
      }
      case 'machine.reboot':
        setTimeout(() => store.host.hostEvent?.('reboot'), 300);
        return 'ok';
      case 'machine.shutdown':
        setTimeout(() => store.host.hostEvent?.('shutdown'), 300);
        return 'ok';

      // Updates (machine.update.*)
      case 'machine.update.status':
      case 'machine.update.refresh':
        return store.updateStatus();
      case 'machine.update.upgrade':
      case 'machine.update.full': {
        // one updater by name; with none (or full), the first with something new
        const pending = Object.keys(store.versions).find((k) => store.versions[k].version !== store.versions[k].remote_version);
        const name = method === 'machine.update.upgrade' && p.name ? String(p.name) : pending;
        if (name) try { store.upgrade(name); } catch (e) { return rethrow(e); }
        return 'ok';
      }
      case 'machine.update.client':
      case 'machine.update.system':
        return 'ok';

      // Kiln OS (its kiln_os component: the C5's device.toml features)
      case 'machine.kiln_os.info':
        // Kiln's _handle_info on a Creator 5 (moonraker/components/kiln_os.py):
        // the features the sim backs (no plugins or lanes until its config
        // has kiln_plugins / kiln_lanes)
        return {
          os_version: store.versions.kiln_os.version.replace(/^v/, ''), api_version: '1.22', kernel: '6.12.0-kiln-sim',
          features: ['3mf_upload', 'print_error', 'webui'], update_channel: 'stable',
          device: { id: 'creator5', codename: 'Creator5', name: 'Flashforge Creator 5 Pro', status: 'supported', features: {}, compatible: [], pending: [], feature_params: {} },
        };
      case 'machine.kiln_os.get_webui':
        return store.webuiState();
      case 'machine.kiln_os.post_webui': {
        const name = String(p.name ?? '');
        if (!name) throw new RpcError(400, 'bad_parameter: name');
        if (!['fluidd', 'mainsail'].includes(name)) throw new RpcError(409, `not_available: ${name}`);
        await new Promise((r) => setTimeout(r, 1000)); // Kiln's root agent switching nginx
        const previous = store.webui;
        store.webui = name;
        return { ...store.webuiState(), previous, changed: previous !== name, message: `The web interface is now ${name}` };
      }

      // Webcams (the shared list; none of its own yet)
      case 'server.webcams.list':
        return { webcams: [...store.webcams.values()] };
      case 'server.webcams.get_item': {
        const cam = store.webcams.get(String(p.name ?? p.uid));
        if (!cam) throw new RpcError(404, `Webcam ${p.name ?? p.uid} not found`);
        return { webcam: cam };
      }
      case 'server.webcams.post_item': {
        const name = String(p.name ?? '');
        if (!name) throw new RpcError(400, 'No webcam name');
        const cam: Json = {
          name, location: 'printer', service: 'mjpegstreamer-adaptive', enabled: true, icon: 'mdiWebcam', target_fps: 15,
          target_fps_idle: 5, stream_url: '', snapshot_url: '', flip_horizontal: false, flip_vertical: false, rotation: 0,
          aspect_ratio: '4:3', extra_data: {}, source: 'database', uid: `cam-${name}`, ...store.webcams.get(name), ...p,
        };
        store.webcams.set(name, cam);
        store.broadcast('notify_webcams_changed', [{ webcams: [...store.webcams.values()] }]);
        return { webcam: cam };
      }
      case 'server.webcams.delete_item': {
        const name = String(p.name ?? '');
        const cam = store.webcams.get(name) ?? [...store.webcams.values()].find((c) => c.uid === p.uid);
        if (!cam) throw new RpcError(404, `Webcam ${name || p.uid} not found`);
        store.webcams.delete(String(cam.name));
        store.broadcast('notify_webcams_changed', [{ webcams: [...store.webcams.values()] }]);
        return { webcam: cam };
      }

      case 'server.sensors.list':
        return { sensors: {} };
      case 'server.spoolman.status':
        return { spoolman_connected: true, pending_reports: [], spool_id: store.spoolman.activeSpool };
      case 'server.spoolman.get_spool_id':
        return { spool_id: store.spoolman.activeSpool };
      case 'server.spoolman.post_spool_id': {
        const id = p.spool_id == null || p.spool_id === '' ? null : Number(p.spool_id);
        store.spoolman.activeSpool = id;
        store.broadcast('notify_active_spool_set', [{ spool_id: id }]);
        return { spool_id: id };
      }
      case 'server.spoolman.proxy': {
        const body = typeof p.body === 'string' ? JSON.parse(p.body) : (p.body ?? null);
        const v2 = p.use_v2_response === true || p.use_v2_response === 'true';
        try {
          const response = store.spoolman.request(String(p.request_method ?? 'GET'), String(p.path ?? ''), body);
          return v2 ? { response, error: null } : response;
        } catch (e) {
          const code = (e as { code?: number }).code ?? 500;
          if (v2) return { response: null, error: { status_code: code, message: (e as Error).message } };
          throw new RpcError(code, (e as Error).message);
        }
      }
    }
    throw new RpcError(-32601, `Method not found: ${method}`);
  }
}

// A Creator 5 Pro's host as Moonraker describes it, its network made up
// (the sim has none of its own): Wi-Fi with a private address
const SYSTEM_INFO = {
  cpu_info: {
    cpu_count: 2, bits: '32bit', processor: 'mips', cpu_desc: 'Ingenic X2600 (simulated)',
    serial_number: 'KILNSIM0001', hardware_desc: 'Flashforge Creator 5 Pro', model: 'Creator 5 Pro (kiln-sim)',
    total_memory: 1048576, memory_units: 'kB',
  },
  sd_info: {},
  distribution: { name: 'Kiln OS (simulated)', id: 'kiln', version: '1.3', version_parts: { major: '1', minor: '3', build_number: '' }, like: 'buildroot', codename: '' },
  available_services: ['klipper', 'moonraker'],
  instance_ids: { moonraker: 'moonraker', klipper: 'klipper' },
  service_state: {
    klipper: { active_state: 'active', sub_state: 'running' },
    moonraker: { active_state: 'active', sub_state: 'running' },
  },
  virtualization: { virt_type: 'none', virt_identifier: 'none' },
  python: { version: [3, 13, 0, 'final', 0], version_string: '3.13.0 (Pyodide)' },
  // Wi-Fi only (Kiln's device.toml: net.ethernet = false)
  network: {
    wlan0: { mac_address: '02:00:00:4b:49:01', ip_addresses: [{ family: 'ipv4', address: '10.42.0.17', is_link_local: false }] },
  },
  canbus: {},
};

// REST paths whose JSON-RPC method isn't the path's own name (Moonraker's
// HTTP API: GET/POST/DELETE on one item)
const REST_METHODS: Record<string, string> = {
  'GET /server/spoolman/status': 'server.spoolman.status',
  'GET /server/spoolman/spool_id': 'server.spoolman.get_spool_id',
  'POST /server/spoolman/spool_id': 'server.spoolman.post_spool_id',
  'POST /server/spoolman/proxy': 'server.spoolman.proxy',
  'GET /server/database/item': 'server.database.get_item',
  'POST /server/database/item': 'server.database.post_item',
  'DELETE /server/database/item': 'server.database.delete_item',
  'GET /server/files/directory': 'server.files.get_directory',
  'POST /server/files/directory': 'server.files.post_directory',
  'DELETE /server/files/directory': 'server.files.delete_directory',
  'GET /server/files/roots': 'server.files.roots',
  'POST /printer/print/start': 'printer.print.start',
  'GET /access/oneshot_token': 'access.oneshot_token',
  'GET /server/history/job': 'server.history.get_job',
  'POST /server/job_queue/job': 'server.job_queue.post_job',
  'GET /machine/device_power/device': 'machine.device_power.get_device',
  'POST /machine/device_power/device': 'machine.device_power.post_device',
  'GET /machine/kiln_os/webui': 'machine.kiln_os.get_webui',
  'POST /machine/kiln_os/webui': 'machine.kiln_os.post_webui',
  'GET /server/webcams/item': 'server.webcams.get_item',
  'POST /server/webcams/item': 'server.webcams.post_item',
  'DELETE /server/webcams/item': 'server.webcams.delete_item',
};

function guessType(p: string): string {
  const ext = p.slice(p.lastIndexOf('.') + 1).toLowerCase();
  return ({ png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', json: 'application/json', gcode: 'text/plain', cfg: 'text/plain', log: 'text/plain', txt: 'text/plain' } as Record<string, string>)[ext] ?? 'application/octet-stream';
}

/** The parts of a multipart/form-data body */
function parseMultipart(body: Uint8Array, boundary: string): { name: string; filename?: string; data: Uint8Array; text: string }[] {
  const all = new TextDecoder('latin1').decode(body); // latin1: one char per byte, so offsets are byte offsets
  const delim = `--${boundary}`;
  const out: { name: string; filename?: string; data: Uint8Array; text: string }[] = [];
  let at = all.indexOf(delim);
  while (at >= 0) {
    const partStart = at + delim.length;
    if (all.startsWith('--', partStart)) break; // the closing delimiter
    const next = all.indexOf(`\r\n${delim}`, partStart);
    if (next < 0) break;
    const sep = all.indexOf('\r\n\r\n', partStart);
    if (sep >= 0 && sep < next) {
      const head = all.slice(partStart, sep);
      const data = body.subarray(sep + 4, next);
      out.push({
        name: /name="([^"]*)"/.exec(head)?.[1] ?? '',
        filename: /filename="([^"]*)"/.exec(head)?.[1],
        data, text: new TextDecoder().decode(data),
      });
    }
    at = next + 2;
  }
  return out;
}
