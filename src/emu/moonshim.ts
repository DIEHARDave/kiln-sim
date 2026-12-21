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

type Json = Record<string, unknown>;
type Rpc = { jsonrpc?: string; id?: number | string; method: string; params?: Json };

export interface MoonShimHost {
  /** A request to klippy's API server; resolves with its result, rejects with its error */
  api(method: string, params: Json): Promise<Json>;
  /** Pyodide's file system */
  fs: { readFile(p: string): Uint8Array; readdir(p: string): string[]; stat(p: string): { size: number; mtime: Date | number; mode: number }; unlink(p: string): void; writeFile(p: string, d: string | Uint8Array): void; mkdirTree(p: string): void; rename(a: string, b: string): void; rmdir(p: string): void };
  /** Each JSON-RPC message for HelixScreen (responses and notifications), as text */
  send(text: string): void;
}

const ROOTS: Record<string, string> = {
  gcodes: '/home/klipper/printer_data/gcodes',
  config: '/home/klipper/printer_data/config',
  logs: '/home/klipper/printer_data/logs',
};
const VERSION = 'v0.9.3-kiln-sim';
const TEMP_OBJECTS = ['extruder', 'extruder1', 'extruder2', 'extruder3', 'heater_bed'];
const TEMP_STORE = 1200; // samples, one a second (Moonraker's)

class RpcError extends Error {
  code: number;
  constructor(code: number, message: string) { super(message); this.code = code; }
}

export class MoonShim {
  private db = new Map<string, Map<string, unknown>>();
  private gcodeStore: { message: string; time: number; type: 'command' | 'response' }[] = [];
  private temps = new Map<string, { temperatures: number[]; targets: number[]; powers: number[] }>();
  private lastStatus: Record<string, Json> = {};
  private subscribed: Json | null = null; // the objects HelixScreen subscribed to
  private state = 'startup';
  private connId = 1;
  private timer: ReturnType<typeof setInterval>;
  private host: MoonShimHost;
  private tag: string;
  /**
   * @param tag  this client's name in klippy's subscription messages (one
   *   API connection serves every client)
   */
  constructor(host: MoonShimHost, tag = 'moon') {
    this.host = host;
    this.tag = tag;
    this.timer = setInterval(() => this.sampleTemps(), 1000);
  }

  /** The client is gone: no more temperature samples */
  close(): void { clearInterval(this.timer); }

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

  /**
   * klippy's state (webhooks.state from the engine's status): Moonraker's
   * klippy notifications, and the subscription again after a restart
   */
  klippyState(state: string): void {
    if (state === this.state) return;
    const was = this.state;
    this.state = state;
    if (state === 'ready') {
      void this.resubscribe();
      this.notify('notify_klippy_ready');
    } else if (state === 'shutdown') {
      this.notify('notify_klippy_shutdown');
    } else if (was === 'ready' || was === 'shutdown') {
      this.notify('notify_klippy_disconnected');
    }
  }

  /** klippy's API messages that are no reply: the subscriptions' updates, G-code output */
  klippyPush(msg: Json): void {
    const params = msg.params as Json | undefined;
    if (msg.method === `${this.tag}_status` && params) {
      const status = params.status as Record<string, Json>;
      for (const [k, v] of Object.entries(status)) this.lastStatus[k] = { ...this.lastStatus[k], ...v };
      this.notify('notify_status_update', [status, params.eventtime]);
    } else if (msg.method === `${this.tag}_gcode` && params) {
      const line = String(params.response);
      this.gcodeStore.push({ message: line, time: Date.now() / 1000, type: 'response' });
      if (this.gcodeStore.length > 1000) this.gcodeStore.shift();
      this.notify('notify_gcode_response', [line]);
    }
  }

  private reply(m: Json) { this.host.send(JSON.stringify(m)); }
  private notify(method: string, params?: unknown[]) {
    this.reply(params ? { jsonrpc: '2.0', method, params } : { jsonrpc: '2.0', method });
  }
  private klippy(method: string, params: Json = {}) {
    if (this.state === 'startup' && method !== 'info') return Promise.reject(new RpcError(503, 'Klippy Disconnected'));
    return this.host.api(method, params);
  }

  private async resubscribe() {
    // the G-code output and the objects, as Moonraker subscribes for its clients
    await this.host.api('gcode/subscribe_output', { response_template: { method: `${this.tag}_gcode` } }).catch(() => {});
    const objects = { ...(this.subscribed ?? {}) };
    for (const t of TEMP_OBJECTS) if (!(t in objects)) objects[t] = ['temperature', 'target', 'power'];
    const r = await this.host.api('objects/subscribe', { objects, response_template: { method: `${this.tag}_status` } }).catch(() => null);
    if (r) for (const [k, v] of Object.entries((r.status ?? {}) as Record<string, Json>)) this.lastStatus[k] = v;
  }

  private sampleTemps() {
    for (const name of TEMP_OBJECTS) {
      const s = this.lastStatus[name];
      if (!s || typeof s.temperature !== 'number') continue;
      let t = this.temps.get(name);
      if (!t) this.temps.set(name, (t = { temperatures: [], targets: [], powers: [] }));
      t.temperatures.push(Math.round((s.temperature as number) * 100) / 100);
      t.targets.push(Number(s.target ?? 0));
      t.powers.push(Number(s.power ?? 0));
      for (const a of [t.temperatures, t.targets, t.powers]) if (a.length > TEMP_STORE) a.shift();
    }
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
    const fs = this.host.fs;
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
          try { data = this.host.fs.readFile(abs); } catch { throw new RpcError(404, `File not found: ${parts.slice(2).join('/')}`); }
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
    this.host.fs.mkdirTree(abs.slice(0, abs.lastIndexOf('/')));
    this.host.fs.writeFile(abs, file.data);
    const item = { path: rel, root, size: file.data.length, modified: Date.now() / 1000, permissions: 'rw' };
    this.notify('notify_filelist_changed', [{ action: 'create_file', item }]);
    return { item, action: 'create_file' };
  }

  private async call(method: string, p: Json): Promise<unknown> {
    switch (method) {
      // The connection and the server
      case 'server.connection.identify':
        return { connection_id: this.connId };
      case 'server.info':
        return {
          klippy_connected: this.state !== 'startup', klippy_state: this.state,
          components: ['klippy_connection', 'application', 'websockets', 'database', 'file_manager', 'machine',
                       'data_store', 'history', 'job_state', 'proc_stats', 'job_queue', 'update_manager', 'webcam'],
          failed_components: [], registered_directories: Object.keys(ROOTS), warnings: [],
          websocket_count: 1, moonraker_version: VERSION, missing_klippy_requirements: [],
          api_version: [1, 5, 0], api_version_string: '1.5.0',
        };
      case 'server.config':
        return { config: { server: { host: '0.0.0.0', port: 7125 }, file_manager: {}, history: {} }, orig: {}, files: [] };
      case 'server.restart':
        return 'ok';
      case 'server.temperature_store': {
        const out: Json = {};
        for (const [k, v] of this.temps) out[k] = p.include_monitors === false ? { temperatures: v.temperatures } : v;
        return out;
      }
      case 'server.gcode_store': {
        const n = Number(p.count ?? 100);
        return { gcode_store: this.gcodeStore.slice(-n) };
      }

      // klippy
      case 'printer.info': {
        if (this.state === 'startup') return { state: 'startup', state_message: 'Klippy is starting', hostname: 'kiln-sim', software_version: 'kiln-sim', cpu_info: 'Pyodide' };
        const r = await this.host.api('info', {});
        return { hostname: 'kiln-sim', ...r };
      }
      case 'printer.objects.list':
        return this.klippy('objects/list');
      case 'printer.objects.query':
        return this.klippy('objects/query', { objects: p.objects ?? {} });
      case 'printer.objects.subscribe': {
        this.subscribed = (p.objects as Json) ?? {};
        const objects = { ...this.subscribed };
        for (const t of TEMP_OBJECTS) if (!(t in objects)) objects[t] = ['temperature', 'target', 'power'];
        const r = await this.klippy('objects/subscribe', { objects, response_template: { method: `${this.tag}_status` } });
        for (const [k, v] of Object.entries((r.status ?? {}) as Record<string, Json>)) this.lastStatus[k] = v;
        // only what was asked for, as Moonraker answers
        const status: Json = {};
        for (const k of Object.keys(this.subscribed)) if (k in (r.status as Json)) status[k] = (r.status as Json)[k];
        return { eventtime: r.eventtime, status };
      }
      case 'printer.gcode.script':
        this.gcodeStore.push({ message: String(p.script), time: Date.now() / 1000, type: 'command' });
        await this.klippy('gcode/script', { script: p.script });
        return 'ok';
      case 'printer.gcode.help':
        return this.klippy('gcode/help');
      case 'printer.emergency_stop':
        await this.host.api('emergency_stop', {});
        return 'ok';
      case 'printer.restart':
        await this.klippy('gcode/restart');
        return 'ok';
      case 'printer.firmware_restart':
        await this.host.api('gcode/firmware_restart', {});
        return 'ok';
      case 'printer.print.start':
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
        return out;
      }
      case 'server.files.get_directory': {
        const [root, rel] = this.splitPath(String(p.path ?? 'gcodes'));
        const { dirs, files } = this.listDir(this.path(root, rel));
        return { dirs, files, disk_usage: { total: 8e9, used: 1e9, free: 7e9 }, root_info: { name: root, permissions: 'rw' } };
      }
      case 'server.files.metadata': {
        const abs = this.path('gcodes', String(p.filename));
        let st;
        try { st = this.host.fs.stat(abs); } catch { throw new RpcError(404, `Metadata not available for <${p.filename}>`); }
        const modified = (st.mtime instanceof Date ? st.mtime.getTime() : Number(st.mtime)) / 1000;
        return { filename: p.filename, size: st.size, modified, print_start_time: null, job_id: null, slicer: 'Unknown' };
      }
      case 'server.files.metascan':
        return this.call('server.files.metadata', p);
      case 'server.files.delete_file': {
        const [root, rel] = this.splitPath(String(p.path));
        this.host.fs.unlink(this.path(root, rel));
        this.notify('notify_filelist_changed', [{ action: 'delete_file', item: { root, path: rel } }]);
        return { item: { root, path: rel }, action: 'delete_file' };
      }
      case 'server.files.post_directory': {
        const [root, rel] = this.splitPath(String(p.path));
        this.host.fs.mkdirTree(this.path(root, rel));
        this.notify('notify_filelist_changed', [{ action: 'create_dir', item: { root, path: rel } }]);
        return { item: { root, path: rel }, action: 'create_dir' };
      }
      case 'server.files.delete_directory': {
        const [root, rel] = this.splitPath(String(p.path));
        this.host.fs.rmdir(this.path(root, rel));
        this.notify('notify_filelist_changed', [{ action: 'delete_dir', item: { root, path: rel } }]);
        return { item: { root, path: rel }, action: 'delete_dir' };
      }
      case 'server.files.move': {
        const [sr, sp] = this.splitPath(String(p.source));
        const [dr, dp] = this.splitPath(String(p.dest));
        this.host.fs.rename(this.path(sr, sp), this.path(dr, dp));
        this.notify('notify_filelist_changed', [{ action: 'move_file', item: { root: dr, path: dp }, source_item: { root: sr, path: sp } }]);
        return { item: { root: dr, path: dp }, source_item: { root: sr, path: sp }, action: 'move_file' };
      }

      // Moonraker's database (this page's run only)
      case 'server.database.list':
        return { namespaces: [...this.db.keys()] };
      case 'server.database.get_item': {
        const ns = String(p.namespace), key = p.key === undefined ? undefined : String(p.key);
        const m = this.db.get(ns);
        if (key === undefined) {
          if (!m) throw new RpcError(404, `Namespace '${ns}' not found`);
          return { namespace: ns, key: null, value: Object.fromEntries(m) };
        }
        if (!m || !m.has(key)) throw new RpcError(404, `Key '${key}' in namespace '${ns}' not found`);
        return { namespace: ns, key, value: m.get(key) };
      }
      case 'server.database.post_item': {
        const ns = String(p.namespace), key = String(p.key);
        if (!this.db.has(ns)) this.db.set(ns, new Map());
        this.db.get(ns)!.set(key, p.value);
        return { namespace: ns, key, value: p.value };
      }
      case 'server.database.delete_item': {
        const ns = String(p.namespace), key = String(p.key);
        const value = this.db.get(ns)?.get(key);
        if (!this.db.get(ns)?.delete(key)) throw new RpcError(404, `Key '${key}' in namespace '${ns}' not found`);
        return { namespace: ns, key, value };
      }

      // History, the job queue (empty here)
      case 'server.history.list':
        return { count: 0, jobs: [] };
      case 'server.history.totals':
        return { job_totals: { total_jobs: 0, total_time: 0, total_print_time: 0, total_filament_used: 0, longest_job: 0, longest_print: 0 }, auxiliary_totals: [] };
      case 'server.job_queue.status':
        return { queued_jobs: [], queue_state: 'ready' };

      // The machine: the simulated printer's host
      case 'machine.system_info':
        return { system_info: SYSTEM_INFO };
      case 'machine.proc_stats':
        return {
          moonraker_stats: [], throttled_state: { bits: 0, flags: [] }, cpu_temp: 48.2,
          network: { lo: { rx_bytes: 0, tx_bytes: 0, bandwidth: 0 }, wlan0: { rx_bytes: 1.2e8, tx_bytes: 3.4e7, bandwidth: 2048 } },
          system_cpu_usage: { cpu: 12, cpu0: 12 }, system_memory: { total: 1048576, available: 612000, used: 436576 },
          system_uptime: performance.now() / 1000, websocket_connections: 1,
        };
      case 'machine.update.status':
        return { busy: false, github_rate_limit: null, github_requests_remaining: null, github_limit_reset_time: null, version_info: {} };
      case 'machine.device_power.devices':
        return { devices: [] };
      case 'server.sensors.list':
        return { sensors: {} };
      case 'server.webcams.list':
        return { webcams: [] };
      case 'server.spoolman.status':
        return { spoolman_connected: false, pending_reports: [], spool_id: null };
    }
    throw new RpcError(-32601, `Method not found: ${method}`);
  }
}

// A Creator 5 Pro's host as Moonraker describes it, its network made up
// (the sim has none of its own): Wi-Fi and Ethernet with private addresses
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
  network: {
    wlan0: { mac_address: '02:00:00:4b:49:01', ip_addresses: [{ family: 'ipv4', address: '10.42.0.17', is_link_local: false }] },
    eth0: { mac_address: '02:00:00:4b:49:02', ip_addresses: [{ family: 'ipv4', address: '10.42.1.17', is_link_local: false }] },
  },
  canbus: {},
};

// REST paths whose JSON-RPC method isn't the path's own name (Moonraker's
// HTTP API: GET/POST/DELETE on one item)
const REST_METHODS: Record<string, string> = {
  'GET /server/database/item': 'server.database.get_item',
  'POST /server/database/item': 'server.database.post_item',
  'DELETE /server/database/item': 'server.database.delete_item',
  'GET /server/files/directory': 'server.files.get_directory',
  'POST /server/files/directory': 'server.files.post_directory',
  'DELETE /server/files/directory': 'server.files.delete_directory',
  'GET /server/files/roots': 'server.files.roots',
  'POST /printer/print/start': 'printer.print.start',
  'GET /access/oneshot_token': 'access.oneshot_token',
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
