// What Moonraker keeps for all its clients, for the sim's Moonraker
// (moonshim.ts: one per HelixScreen connection, and one for its REST
// requests): the database, the G-code and temperature stores, print
// history and the job queue (driven by klippy's print_stats, which this
// store subscribes to itself), power devices, webcams, update and web UI
// state, and the host's stats. Changes are announced to every client, as
// Moonraker's notifications.
//
// Copyright (C) 2026  Hunter Laux
// This file may be distributed under the terms of the GNU GPLv3 license.

import { Spoolman } from './spoolman.ts';

export type Json = Record<string, unknown>;

export interface StoreFS {
  readFile(p: string): Uint8Array;
  readdir(p: string): string[];
  stat(p: string): { size: number; mtime: Date | number; mode: number };
  unlink(p: string): void;
  writeFile(p: string, d: string | Uint8Array): void;
  mkdirTree(p: string): void;
  rename(a: string, b: string): void;
  rmdir(p: string): void;
}

export interface StoreHost {
  /** A request to klippy's API server */
  api(method: string, params: Json): Promise<Json>;
  /** Pyodide's file system (null before klippy's Python is up) */
  fs: StoreFS | null;
  /**
   * Moonraker or the host goes away: 'moonraker' (server.restart: back at
   * once), 'reboot' (back in a few seconds, klippy restarted), 'shutdown'
   * (off until the page turns it on). The worker closes the clients
   */
  hostEvent?(kind: 'moonraker' | 'reboot' | 'shutdown'): void;
}

/** One Moonraker client, as the store sees it */
export interface StoreClient {
  notify(method: string, params?: unknown[]): void;
  /** klippy came back: subscribe again */
  klippyReady(): void;
}

export const ROOTS: Record<string, string> = {
  gcodes: '/home/klipper/printer_data/gcodes',
  config: '/home/klipper/printer_data/config',
  logs: '/home/klipper/printer_data/logs',
};
const TEMP_STORE = 1200; // samples, one a second (Moonraker's)
const TEMP_KINDS = /^(extruder\d*|heater_bed|heater_generic .+|temperature_sensor .+|temperature_fan .+)$/;
const TAG = 'store';

export interface HistoryJob {
  job_id: string;
  exists: boolean;
  end_time: number | null;
  filament_used: number;
  filename: string;
  metadata: Json;
  print_duration: number;
  status: string;
  start_time: number;
  total_duration: number;
  user: string;
  auxiliary_data: unknown[];
}

export class MoonStore {
  readonly clients = new Set<StoreClient>();
  readonly db = new Map<string, Map<string, unknown>>();
  readonly gcodeStore: { message: string; time: number; type: 'command' | 'response' }[] = [];
  readonly temps = new Map<string, { temperatures: number[]; targets: number[]; powers: number[] }>();
  readonly history: HistoryJob[] = [];
  readonly queue: { state: 'ready' | 'paused' | 'loading' | 'starting'; jobs: { job_id: string; filename: string; time_added: number; time_in_queue: number }[] } = { state: 'ready', jobs: [] };
  readonly power = new Map<string, { device: string; status: 'on' | 'off'; locked_while_printing: boolean; type: string; is_shutdown: boolean }>();
  readonly webcams = new Map<string, Json>();
  readonly spoolman = new Spoolman();
  private filamentSeen = 0;
  webui = 'fluidd';
  /** Kiln OS's update (machine.update.*): a newer version on offer until upgraded */
  readonly versions: Record<string, { version: string; remote_version: string; channel: string; name: string; configured_type: string }> = {
    kiln_os: { name: 'kiln_os', version: 'v1.3.0', remote_version: 'v1.3.1', channel: 'stable', configured_type: 'zip' },
    klipper: { name: 'klipper', version: 'v0.13.0-kiln', remote_version: 'v0.13.0-kiln', channel: 'stable', configured_type: 'git_repo' },
    moonraker: { name: 'moonraker', version: 'v0.9.3', remote_version: 'v0.9.3', channel: 'stable', configured_type: 'git_repo' },
  };
  state = 'startup';
  /** klippy's objects (print_stats, the heaters) as this store last heard them */
  readonly status: Record<string, Json> = {};
  tempObjects: string[] = ['extruder', 'heater_bed'];
  private nextJob = 1;
  private bootTime = Date.now() / 1000 - 3 * 86400 - 5 * 3600; // up a few days
  private net = { rx: 1.2e8, tx: 3.4e7 };
  private updating = false;
  private timer: ReturnType<typeof setInterval>;

  readonly host: StoreHost;

  constructor(host: StoreHost) {
    this.host = host;
    this.seedHistory();
    this.power.set('printer_plug', { device: 'printer_plug', status: 'on', locked_while_printing: true, type: 'tplink_smartplug', is_shutdown: false });
    this.power.set('enclosure_exhaust', { device: 'enclosure_exhaust', status: 'off', locked_while_printing: false, type: 'gpio', is_shutdown: false });
    this.timer = setInterval(() => this.tick(), 1000);
  }

  /** No more ticks (tests) */
  close(): void { clearInterval(this.timer); }

  // ---- clients and notifications

  broadcast(method: string, params?: unknown[]): void {
    for (const c of this.clients) c.notify(method, params);
  }

  /** klippy's state, from the worker's poll: the klippy notifications, subscriptions again */
  klippyState(state: string): void {
    if (state === this.state) return;
    const was = this.state;
    this.state = state;
    if (state === 'ready') {
      void this.subscribe();
      for (const c of this.clients) c.klippyReady();
      this.broadcast('notify_klippy_ready');
    } else if (state === 'shutdown') {
      this.broadcast('notify_klippy_shutdown');
    } else if (was === 'ready' || was === 'shutdown') {
      this.broadcast('notify_klippy_disconnected');
    }
  }

  /** klippy's messages for this store's own subscriptions; false when not ours */
  klippyPush(msg: Json): boolean {
    const params = msg.params as Json | undefined;
    if (msg.method === `${TAG}_status` && params) {
      this.applyStatus(params.status as Record<string, Json>);
      return true;
    }
    if (msg.method === `${TAG}_gcode` && params) {
      const line = String(params.response);
      this.logGcode(line, 'response');
      this.broadcast('notify_gcode_response', [line]);
      return true;
    }
    return false;
  }

  logGcode(message: string, type: 'command' | 'response'): void {
    this.gcodeStore.push({ message, time: Date.now() / 1000, type });
    if (this.gcodeStore.length > 1000) this.gcodeStore.shift();
  }

  private async subscribe() {
    const api = this.host.api;
    await api('gcode/subscribe_output', { response_template: { method: `${TAG}_gcode` } }).catch(() => {});
    const list = await api('objects/list', {}).catch(() => null);
    const names = (list?.objects as string[] | undefined) ?? [];
    this.tempObjects = names.filter((n) => TEMP_KINDS.test(n));
    if (!this.tempObjects.length) this.tempObjects = ['extruder', 'heater_bed'];
    const objects: Json = { print_stats: null, virtual_sdcard: ['progress', 'file_path'] };
    for (const t of this.tempObjects) objects[t] = ['temperature', 'target', 'power', 'speed'];
    const r = await api('objects/subscribe', { objects, response_template: { method: `${TAG}_status` } }).catch(() => null);
    if (r) this.applyStatus((r.status ?? {}) as Record<string, Json>, true);
  }

  // ---- print_stats: history and the job queue

  get printState(): string {
    return String(this.status.print_stats?.state ?? 'standby');
  }

  get printing(): boolean {
    return this.printState === 'printing' || this.printState === 'paused';
  }

  private applyStatus(status: Record<string, Json>, initial = false) {
    const before = this.printState;
    for (const [k, v] of Object.entries(status)) this.status[k] = { ...this.status[k], ...v };
    // Moonraker's spoolman component: what the print feeds comes off the active spool
    const used = Number(this.status.print_stats?.filament_used ?? 0);
    if (used < this.filamentSeen) this.filamentSeen = 0; // a new print
    if (!initial && this.spoolman.activeSpool !== null && used > this.filamentSeen) this.spoolman.useLength(this.spoolman.activeSpool, used - this.filamentSeen);
    this.filamentSeen = used;
    const after = this.printState;
    if (initial || before === after) return;
    const ps = this.status.print_stats ?? {};
    const filename = String(ps.filename ?? '');
    const current = this.history.find((j) => j.status === 'in_progress');
    if (after === 'printing' && !current && filename) {
      const job: HistoryJob = {
        job_id: (this.nextJob++).toString(16).padStart(6, '0'), exists: true, end_time: null,
        filament_used: 0, filename, metadata: this.metadataFor(filename) ?? {}, print_duration: 0,
        status: 'in_progress', start_time: Date.now() / 1000, total_duration: 0, user: '_TRUSTED_USER_', auxiliary_data: [],
      };
      this.history.unshift(job);
      this.broadcast('notify_history_changed', [{ action: 'added', job }]);
      if (this.queue.state === 'loading' || this.queue.state === 'starting') this.setQueueState('ready');
    } else if (current && (after === 'complete' || after === 'cancelled' || after === 'error' || after === 'standby')) {
      current.status = after === 'standby' ? 'interrupted' : after;
      current.end_time = Date.now() / 1000;
      current.print_duration = Number(ps.print_duration ?? current.print_duration);
      current.total_duration = Number(ps.total_duration ?? current.end_time - current.start_time);
      current.filament_used = Number(ps.filament_used ?? 0);
      this.broadcast('notify_history_changed', [{ action: 'finished', job: current }]);
      if (after === 'complete') this.queueNext();
    }
  }

  private seedHistory() {
    // a printer that has been used: two weeks of jobs
    const now = Date.now() / 1000;
    const jobs: [string, string, number, number, string][] = [
      ['calibration_cube_20mm.gcode', 'completed', 13, 1980, 'PLA'],
      ['quick_cube_10mm.gcode', 'completed', 11, 640, 'PLA'],
      ['benchy_4color.gcode', 'completed', 9, 7420, 'PLA'],
      ['phone_stand.gcode', 'cancelled', 6, 1210, 'PETG'],
      ['cable_clips_x8.gcode', 'completed', 4, 2890, 'PETG'],
      ['tool_holder.gcode', 'error', 2, 3650, 'PLA'],
    ];
    for (const [filename, status, daysAgo, dur, filament_type] of jobs) {
      const start = now - daysAgo * 86400 - 3600 * 5;
      this.history.push({
        job_id: (this.nextJob++).toString(16).padStart(6, '0'), exists: filename.includes('cube'), end_time: start + dur * 1.08,
        filament_used: Math.round(dur * 0.9), filename, metadata: { estimated_time: dur, filament_total: Math.round(dur * 0.9), filament_type },
        print_duration: status === 'completed' ? dur : dur * 0.4, status, start_time: start, total_duration: dur * 1.08,
        user: '_TRUSTED_USER_', auxiliary_data: [],
      });
    }
    this.history.sort((a, b) => b.start_time - a.start_time);
  }

  historyList(p: Json): Json {
    let jobs = [...this.history];
    const since = Number(p.since ?? 0), before = Number(p.before ?? 0);
    if (since) jobs = jobs.filter((j) => j.start_time > since);
    if (before) jobs = jobs.filter((j) => j.start_time < before);
    if (p.order === 'asc') jobs.reverse();
    const start = Number(p.start ?? 0), limit = Number(p.limit ?? 50);
    return { count: jobs.length, jobs: jobs.slice(start, start + limit).map((j) => this.withFileMetadata(j)) };
  }

  /**
   * A job's metadata as Moonraker records it at the start: the file's (its
   * thumbnails, slicer, filament) for a seeded job whose file is on the
   * printer, which the store can't read before the files are there
   */
  withFileMetadata(job: HistoryJob): HistoryJob {
    if (!job.exists || job.metadata.thumbnails) return job;
    const meta = this.metadataFor(job.filename);
    if (meta) job.metadata = { ...meta, ...job.metadata, thumbnails: meta.thumbnails };
    return job;
  }

  historyTotals(): Json {
    const done = this.history.filter((j) => j.status !== 'in_progress');
    const sum = (f: (j: HistoryJob) => number) => done.reduce((a, j) => a + f(j), 0);
    return {
      job_totals: {
        total_jobs: done.length, total_time: sum((j) => j.total_duration), total_print_time: sum((j) => j.print_duration),
        total_filament_used: sum((j) => j.filament_used),
        longest_job: Math.max(0, ...done.map((j) => j.total_duration)), longest_print: Math.max(0, ...done.map((j) => j.print_duration)),
      },
      auxiliary_totals: [],
    };
  }

  setQueueState(state: MoonStore['queue']['state']) {
    this.queue.state = state;
    this.broadcast('notify_job_queue_changed', [{ action: 'state_changed', updated_queue: null, queue_state: state }]);
  }

  queueChanged(action: string) {
    this.broadcast('notify_job_queue_changed', [{ action, updated_queue: this.queueStatus().queued_jobs, queue_state: this.queue.state }]);
  }

  queueStatus(): { queued_jobs: Json[]; queue_state: string } {
    const now = Date.now() / 1000;
    for (const j of this.queue.jobs) j.time_in_queue = now - j.time_added;
    return { queued_jobs: this.queue.jobs.map((j) => ({ ...j })), queue_state: this.queue.state };
  }

  queueAdd(filenames: string[]) {
    for (const filename of filenames)
      this.queue.jobs.push({ job_id: `q${(this.nextJob++).toString(16).padStart(6, '0')}`, filename, time_added: Date.now() / 1000, time_in_queue: 0 });
    this.queueChanged('jobs_added');
  }

  /** The next queued job, when the queue is ready and the printer idle */
  queueNext(delayMs = 2000) {
    if (this.queue.state !== 'ready' || !this.queue.jobs.length) return;
    this.setQueueState('loading');
    setTimeout(() => {
      const job = this.queue.jobs.shift();
      if (!job || this.printing) { this.setQueueState('ready'); return; }
      this.queueChanged('job_loaded');
      this.setQueueState('starting');
      this.host.api('gcode/script', { script: `SDCARD_PRINT_FILE FILENAME="${job.filename.replace(/"/g, '')}"` })
        .catch(() => this.setQueueState('ready'));
    }, delayMs);
  }

  // ---- file metadata (Moonraker's slicer parsing, the common slicers)

  private metaCache = new Map<string, { mtime: number; meta: Json }>();

  metadataFor(filename: string): Json | null {
    const fs = this.host.fs;
    if (!fs) return null;
    const abs = `${ROOTS.gcodes}/${filename.replace(/^\/+/, '')}`;
    let st;
    try { st = fs.stat(abs); } catch { return null; }
    const mtime = (st.mtime instanceof Date ? st.mtime.getTime() : Number(st.mtime)) / 1000;
    const hit = this.metaCache.get(abs);
    if (hit && hit.mtime === mtime) return hit.meta;
    const data = fs.readFile(abs);
    const dec = new TextDecoder();
    const head = dec.decode(data.subarray(0, 65536));
    const tail = data.length > 65536 ? dec.decode(data.subarray(Math.max(65536, data.length - 65536))) : '';
    const meta: Json = { size: st.size, modified: mtime, uuid: '', filename, print_start_time: null, job_id: null, slicer: 'Unknown' };
    parseSlicer(head + '\n' + tail, meta);
    const thumbs = this.extractThumbs(head, filename);
    if (thumbs.length) meta.thumbnails = thumbs;
    const last = this.history.find((j) => j.filename === filename);
    if (last) { meta.print_start_time = last.start_time; meta.job_id = last.job_id; }
    this.metaCache.set(abs, { mtime, meta });
    return meta;
  }

  /** The G-code's embedded thumbnails into gcodes/.thumbs/, as Moonraker does */
  private extractThumbs(head: string, filename: string): Json[] {
    const fs = this.host.fs!;
    const out: Json[] = [];
    const dir = filename.includes('/') ? filename.slice(0, filename.lastIndexOf('/') + 1) : '';
    const stem = filename.slice(dir.length).replace(/\.[^.]+$/, '');
    const re = /; thumbnail(?:_PNG)? begin (\d+)x(\d+) \d+\r?\n([\s\S]*?); thumbnail(?:_PNG)? end/g;
    for (let m; (m = re.exec(head)); ) {
      const b64 = m[3].replace(/^;\s?/gm, '').replace(/\s+/g, '');
      let bytes: Uint8Array;
      try { bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)); } catch { continue; }
      const rel = `.thumbs/${stem}-${m[1]}x${m[2]}.png`;
      const absDir = `${ROOTS.gcodes}/${dir}.thumbs`;
      try { fs.mkdirTree(absDir); fs.writeFile(`${ROOTS.gcodes}/${dir}${rel}`, bytes); } catch { continue; }
      out.push({ width: Number(m[1]), height: Number(m[2]), size: bytes.length, relative_path: rel });
    }
    return out;
  }

  // ---- the host

  /** Disk use of the printer's storage: the files there, on an 8 GB card */
  diskUsage(): Json {
    let used = 0;
    const fs = this.host.fs;
    const walk = (p: string) => {
      if (!fs) return;
      let names: string[] = [];
      try { names = fs.readdir(p).filter((n) => n !== '.' && n !== '..'); } catch { return; }
      for (const n of names) {
        const st = fs.stat(`${p}/${n}`);
        if ((st.mode & 0o170000) === 0o040000) walk(`${p}/${n}`);
        else used += st.size;
      }
    };
    for (const r of Object.values(ROOTS)) walk(r);
    const total = 7.3e9, base = 1.9e9;
    return { total, used: base + used, free: total - base - used };
  }

  procStats(): Json {
    const now = Date.now() / 1000;
    const busy = this.printing ? 18 : 0;
    const jitter = () => Math.random() * 6;
    return {
      moonraker_stats: [{ time: now, cpu_usage: 2 + jitter() / 3, memory: 41200, mem_units: 'kB' }],
      throttled_state: { bits: 0, flags: [] },
      cpu_temp: 45 + Math.random() * 3 + (this.printing ? 8 : 0),
      network: {
        lo: { rx_bytes: 1.4e6, tx_bytes: 1.4e6, rx_packets: 9100, tx_packets: 9100, rx_errs: 0, tx_errs: 0, rx_drop: 0, tx_drop: 0, bandwidth: 120 },
        wlan0: { rx_bytes: this.net.rx, tx_bytes: this.net.tx, rx_packets: Math.round(this.net.rx / 900), tx_packets: Math.round(this.net.tx / 600), rx_errs: 0, tx_errs: 0, rx_drop: 3, tx_drop: 0, bandwidth: 2048 + Math.random() * 512 },
      },
      system_cpu_usage: { cpu: 9 + busy + jitter(), cpu0: 10 + busy + jitter(), cpu1: 8 + busy + jitter() },
      system_memory: { total: 1048576, available: 598000 - busy * 900, used: 450576 + busy * 900 },
      system_uptime: now - this.bootTime,
      websocket_connections: this.clients.size,
    };
  }

  /**
   * The temperature store's series for heaters and sensors it has none for
   * yet: the printer sat idle before the page came, so Moonraker's store
   * already holds its last 20 minutes, flat at the first reading, heaters
   * off (asked before the first sample, too: HelixScreen's chart at connect)
   */
  seedTemps(): void {
    for (const name of this.tempObjects) {
      const s = this.status[name];
      if (this.temps.has(name) || !s || typeof s.temperature !== 'number') continue;
      const n = TEMP_STORE - 1;
      this.temps.set(name, {
        temperatures: Array(n).fill(Math.round((s.temperature as number) * 100) / 100),
        targets: Array(n).fill(0), powers: Array(n).fill(0),
      });
    }
  }

  private tick() {
    // temperature store: one sample a second
    this.seedTemps();
    for (const name of this.tempObjects) {
      const s = this.status[name];
      const t = this.temps.get(name);
      if (!s || !t || typeof s.temperature !== 'number') continue;
      t.temperatures.push(Math.round((s.temperature as number) * 100) / 100);
      t.targets.push(Number(s.target ?? 0));
      t.powers.push(Number(s.power ?? 0));
      for (const a of [t.temperatures, t.targets, t.powers]) if (a.length > TEMP_STORE) a.shift();
    }
    // the host's stats, as Moonraker's proc_stats component sends them
    this.net.rx += 1800 + Math.random() * 900;
    this.net.tx += 900 + Math.random() * 400;
    if (this.clients.size) {
      const p = this.procStats();
      this.broadcast('notify_proc_stat_update', [{
        moonraker_stats: (p.moonraker_stats as Json[])[0], cpu_temp: p.cpu_temp, network: p.network,
        system_cpu_usage: p.system_cpu_usage, system_memory: p.system_memory, websocket_connections: p.websocket_connections,
      }]);
    }
  }

  // ---- power, updates

  setPower(name: string, action: string): Json {
    const d = this.power.get(name);
    if (!d) throw Object.assign(new Error(`No valid power device named ${name}`), { code: 404 });
    if (action === 'toggle') action = d.status === 'on' ? 'off' : 'on';
    if (action === 'on' || action === 'off') {
      if (d.locked_while_printing && this.printing && action === 'off')
        throw Object.assign(new Error(`Unable to change power for ${name} while printing`), { code: 400 });
      if (d.status !== action) {
        d.status = action;
        this.broadcast('notify_power_changed', [{ ...d }]);
      }
    }
    return { [name]: d.status };
  }

  /** Kiln's web interface switch (GET /machine/kiln_os/webui) */
  webuiState(): Json {
    return {
      webui: this.webui, default: 'fluidd', served: this.webui, available: ['fluidd', 'mainsail'],
      versions: { fluidd: 'v1.34.3', mainsail: 'v2.14.0' }, plugin: null, update_entries: [this.webui],
      update_entries_pending: false, moonraker_restart_needed: false,
    };
  }

  updateStatus(): Json {
    const version_info: Json = {};
    for (const [k, v] of Object.entries(this.versions)) {
      version_info[k] = {
        ...v, current_hash: '', remote_hash: '', is_dirty: false, is_valid: true, corrupt: false, detached: false,
        debug_enabled: false, commits_behind: v.version === v.remote_version ? [] : [{ subject: `Kiln OS ${v.remote_version}`, author: 'Kiln OS', date: String(Math.floor(Date.now() / 1000) - 86400), sha: '', message: '', tag: v.remote_version }],
        git_messages: [], info_tags: [], recovery_url: '', remote_url: '', warnings: [], anomalies: [],
      };
    }
    version_info.system = { package_count: 0, package_list: [] };
    return { busy: this.updating, github_rate_limit: 60, github_requests_remaining: 60, github_limit_reset_time: 0, version_info };
  }

  /** An upgrade: progress messages over ~10 s, then the new version (Kiln OS: and a reboot) */
  upgrade(name: string) {
    const v = this.versions[name];
    if (!v) throw Object.assign(new Error(`Updater ${name} not available`), { code: 404 });
    if (this.updating) throw Object.assign(new Error('Update in progress'), { code: 400 });
    if (this.printing) throw Object.assign(new Error('Unable to update while printing'), { code: 400 });
    this.updating = true;
    const steps = [`Updating ${name}...`, 'Downloading update...', 'Verifying update...', 'Installing update...', `${name} updated to ${v.remote_version}`];
    steps.forEach((message, i) => setTimeout(() => {
      const complete = i === steps.length - 1;
      if (complete) { v.version = v.remote_version; this.updating = false; }
      this.broadcast('notify_update_response', [{ application: name, proc_id: 1, message, complete }]);
      if (complete) {
        this.broadcast('notify_update_refreshed', [this.updateStatus()]);
        if (name === 'kiln_os') setTimeout(() => this.host.hostEvent?.('reboot'), 1000);
      }
    }, 1500 * (i + 1)));
  }
}

/** The slicer's settings from a G-code's comments (Moonraker's metadata.py, the main slicers) */
function parseSlicer(text: string, meta: Json) {
  const num = (re: RegExp) => { const m = re.exec(text); return m ? Number(m[1]) : undefined; };
  const str = (re: RegExp) => re.exec(text)?.[1]?.trim();
  const dur = (s?: string) => {
    if (!s) return undefined;
    let t = 0;
    for (const [, n, u] of s.matchAll(/(\d+(?:\.\d+)?)\s*([dhms])/g)) t += Number(n) * ({ d: 86400, h: 3600, m: 60, s: 1 } as Record<string, number>)[u];
    return t || undefined;
  };
  const gen = /generated by (\S+) ?([\w.+-]*)/i.exec(text) ?? /;\s*(Cura)_SteamEngine ([\w.]+)/.exec(text);
  if (gen) { meta.slicer = gen[1]; meta.slicer_version = gen[2]; }
  const set = (k: string, v: unknown) => { if (v !== undefined && !(typeof v === 'number' && Number.isNaN(v))) meta[k] = v; };
  set('estimated_time', dur(str(/estimated printing time(?: \(normal mode\))?\s*[=:]\s*([^\n]+)/i)) ?? num(/;TIME:(\d+)/) ?? num(/;\s*total estimated time:\s*(\d+)/i));
  set('filament_total', num(/filament used \[mm\]\s*=\s*([\d.]+)/i) ?? ((m) => (m === undefined ? undefined : m * 1000))(num(/;Filament used:\s*([\d.]+)m/i)));
  set('filament_weight_total', num(/(?:total )?filament used \[g\]\s*=\s*([\d.]+)/i));
  set('filament_type', str(/;\s*filament_type\s*=\s*([^\n;]+)/i) ?? str(/;\s*FILAMENT_TYPE:\s*([^\n]+)/i));
  set('filament_name', str(/;\s*filament_settings_id\s*=\s*"?([^"\n;]+)/i));
  set('layer_height', num(/;\s*layer_height\s*=\s*([\d.]+)/i) ?? num(/;Layer height:\s*([\d.]+)/i));
  set('first_layer_height', num(/;\s*first_layer_height\s*=\s*([\d.]+)/i) ?? num(/;\s*initial_layer_print_height\s*=\s*([\d.]+)/i));
  set('nozzle_diameter', num(/;\s*nozzle_diameter\s*=\s*([\d.]+)/i));
  set('first_layer_extr_temp', num(/;\s*(?:first_layer_temperature|nozzle_temperature_initial_layer)\s*=\s*([\d.]+)/i));
  set('first_layer_bed_temp', num(/;\s*(?:first_layer_bed_temperature|bed_temperature_initial_layer_single|hot_plate_temp_initial_layer)\s*=\s*([\d.]+)/i));
  set('layer_count', num(/;\s*total layer number:\s*(\d+)/i) ?? num(/;LAYER_COUNT:(\d+)/) ?? num(/TOTAL_LAYER=(\d+)/));
  set('object_height', num(/;\s*max_z_height:\s*([\d.]+)/i) ?? num(/;MAXZ:([\d.]+)/));
  const color = str(/;\s*(?:extruder_colour|filament_colour)\s*=\s*([^\n]+)/i);
  if (color) meta.filament_colors = color.split(/[;,]/).map((c) => c.replace(/"/g, '').trim()).filter(Boolean);
}
