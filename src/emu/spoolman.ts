// A Spoolman server for the simulated printer, behind Moonraker's spoolman
// component (server.spoolman.*): vendors, filaments and spools as Spoolman's
// REST API (v1) has them, kept in memory, seeded with the four spools on the
// Creator 5's holders and a couple on the shelf.
//
// Copyright (C) 2026  Hunter Laux
// This file may be distributed under the terms of the GNU GPLv3 license.

type Json = Record<string, any>;

export class SpoolmanError extends Error {
  code: number;
  constructor(code: number, message: string) { super(message); this.code = code; }
}

const iso = (t: number) => new Date(t * 1000).toISOString().replace(/\.\d+Z$/, 'Z');

export class Spoolman {
  vendors: Json[] = [];
  filaments: Json[] = [];
  spools: Json[] = [];
  fields: Record<string, Json[]> = { vendor: [], filament: [], spool: [] };
  /** Moonraker's active spool (server.spoolman.post_spool_id) */
  activeSpool: number | null = 1;
  private ids = { vendor: 1, filament: 1, spool: 1 };

  constructor(now = Date.now() / 1000) {
    const day = 86400;
    const v = (name: string, empty: number) => this.add('vendor', { name, empty_spool_weight: empty, comment: null, extra: {} }, now - 90 * day);
    const polymaker = v('Polymaker', 140), esun = v('eSUN', 224), prusament = v('Prusament', 201);
    const f = (vendor: Json, name: string, material: string, color: string, ext: number, bed: number, price: number, density = 1.24) =>
      this.add('filament', {
        name, vendor, material, price, density, diameter: 1.75, weight: 1000, spool_weight: vendor.empty_spool_weight,
        color_hex: color, settings_extruder_temp: ext, settings_bed_temp: bed, article_number: null, comment: null,
        multi_color_hexes: null, multi_color_direction: null, external_id: null, extra: {},
      }, now - 60 * day);
    const orange = f(polymaker, 'PolyLite Orange', 'PLA', 'F28C28', 210, 60, 24.99);
    const green = f(esun, 'PLA+ Green', 'PLA', '50A05A', 215, 60, 19.99);
    const purple = f(prusament, 'Galaxy Purple', 'PLA', '6E5BBE', 215, 60, 29.99);
    const black = f(polymaker, 'PolyLite Black', 'PETG', '2B2B2B', 240, 80, 25.99, 1.27);
    const white = f(esun, 'PLA+ White', 'PLA', 'F2F2F2', 215, 60, 19.99);
    const s = (filament: Json, remaining: number, location: string, usedDaysAgo: number | null) =>
      this.add('spool', {
        filament, initial_weight: 1000, spool_weight: filament.spool_weight, remaining_weight: remaining,
        location, lot_nr: null, comment: null, archived: false, price: null, extra: {},
        first_used: usedDaysAgo === null ? null : iso(now - (usedDaysAgo + 20) * day),
        last_used: usedDaysAgo === null ? null : iso(now - usedDaysAgo * day),
      }, now - 45 * day);
    s(orange, 612, 'Creator 5 T0', 2);
    s(green, 845, 'Creator 5 T1', 4);
    s(purple, 377, 'Creator 5 T2', 9);
    s(black, 958, 'Creator 5 T3', 6);
    s(white, 1000, 'Shelf', null);
    s(orange, 1000, 'Shelf', null);
  }

  private add(kind: 'vendor' | 'filament' | 'spool', body: Json, registered = Date.now() / 1000): Json {
    const item = { id: this.ids[kind]++, registered: iso(registered), ...body };
    if (kind === 'spool') this.derive(item);
    this.list(kind).push(item);
    return item;
  }

  private list(kind: string): Json[] {
    if (kind === 'vendor') return this.vendors;
    if (kind === 'filament') return this.filaments;
    if (kind === 'spool') return this.spools;
    throw new SpoolmanError(404, 'Not Found');
  }

  /** A spool's weights and lengths that follow from each other (Spoolman's) */
  private derive(sp: Json) {
    const f = sp.filament;
    const initial = sp.initial_weight ?? f.weight ?? 1000;
    if (sp.used_weight === undefined || sp.remaining_weight !== undefined) {
      sp.remaining_weight = Math.max(0, sp.remaining_weight ?? initial);
      sp.used_weight = Math.max(0, initial - sp.remaining_weight);
    } else {
      sp.remaining_weight = Math.max(0, initial - sp.used_weight);
    }
    // grams to mm of 1.75 mm filament: g / (density g/cm³ × area cm²) × 10
    const perMm = (f.density ?? 1.24) * Math.PI * (f.diameter / 20) ** 2 / 10;
    sp.used_length = Math.round(sp.used_weight / perMm);
    sp.remaining_length = Math.round(sp.remaining_weight / perMm);
  }

  private find(kind: string, id: number): Json {
    const item = this.list(kind).find((x) => x.id === id);
    if (!item) throw new SpoolmanError(404, `No ${kind} with ID ${id} found.`);
    return item;
  }

  /** The body's references (vendor_id, filament_id) as the objects they name */
  private resolve(kind: string, body: Json): Json {
    const out = { ...body };
    if (kind === 'filament' && 'vendor_id' in out) { out.vendor = out.vendor_id == null ? null : this.find('vendor', Number(out.vendor_id)); delete out.vendor_id; }
    if (kind === 'spool' && 'filament_id' in out) { out.filament = this.find('filament', Number(out.filament_id)); delete out.filament_id; }
    return out;
  }

  /** Use up filament on a spool, in mm (Moonraker's tracking during a print) */
  useLength(id: number, mm: number) {
    const sp = this.spools.find((x) => x.id === id);
    if (!sp || mm <= 0) return;
    const f = sp.filament;
    const grams = mm * (f.density ?? 1.24) * Math.PI * (f.diameter / 20) ** 2 / 10;
    sp.remaining_weight = Math.max(0, sp.remaining_weight - grams);
    delete sp.used_weight;
    this.derive(sp);
    sp.last_used = iso(Date.now() / 1000);
    sp.first_used ??= sp.last_used;
  }

  /** One proxied request: server.spoolman.proxy's request_method, path and body */
  request(method: string, path: string, body: Json | null): unknown {
    const u = new URL(path, 'http://spoolman');
    const parts = u.pathname.replace(/^\/v1\/?/, '').split('/').filter(Boolean);
    const [kind, idText, extra] = parts;
    method = method.toUpperCase();
    if (kind === 'info') return { version: '0.22.1', debug_mode: false, automatic_backups: true, data_dir: '/data', logs_dir: '/data/logs', backups_dir: '/data/backups', db_type: 'sqlite', git_commit: null, build_date: null };
    if (kind === 'health') return { status: 'healthy' };
    if (kind === 'setting') {
      if (idText === 'currency') return { value: '"USD"', is_set: false, type: 'string' };
      return {};
    }
    if (kind === 'field') {
      const list = this.fields[idText] ?? (() => { throw new SpoolmanError(404, 'Not Found'); })();
      if (!extra) return list;
      if (method === 'POST') {
        const i = list.findIndex((x) => x.key === extra);
        const field = { key: extra, entity_type: idText, order: 0, default_value: null, choices: null, multi_choice: null, unit: null, ...body };
        if (i >= 0) list[i] = field; else list.push(field);
        return list;
      }
      if (method === 'DELETE') { this.fields[idText] = list.filter((x) => x.key !== extra); return this.fields[idText]; }
    }
    if (kind === 'external') return [];
    if (kind === 'material') return [...new Set(this.filaments.map((f) => f.material))];
    if (kind === 'location') return [...new Set(this.spools.map((s) => s.location).filter(Boolean))];
    const list = this.list(kind);
    if (!idText) {
      if (method === 'POST') return this.add(kind as 'vendor', this.resolve(kind, body ?? {}));
      if (method !== 'GET') throw new SpoolmanError(405, 'Method Not Allowed');
      let items = list;
      for (const [k, v] of u.searchParams) {
        if (k === 'limit' || k === 'offset' || k === 'sort') continue;
        if (k === 'allow_archived') continue;
        const path = k.replace(/_id$/, '.id').split('.');
        items = items.filter((x) => String(path.reduce((o: any, p) => o?.[p], x)) === v);
      }
      if (kind === 'spool' && u.searchParams.get('allow_archived') !== 'true') items = items.filter((x) => !x.archived);
      const off = Number(u.searchParams.get('offset') ?? 0), lim = Number(u.searchParams.get('limit') ?? 0);
      return items.slice(off, lim ? off + lim : undefined);
    }
    const id = Number(idText);
    const item = this.find(kind, id);
    if (method === 'GET') return item;
    if (method === 'PATCH') {
      Object.assign(item, this.resolve(kind, body ?? {}));
      if (kind === 'spool') { if (body && 'used_weight' in body && !('remaining_weight' in body)) delete item.remaining_weight; this.derive(item); }
      // the change shows in what refers to it
      if (kind === 'vendor') for (const f of this.filaments) if (f.vendor?.id === id) f.vendor = item;
      if (kind === 'filament') for (const s of this.spools) if (s.filament.id === id) { s.filament = item; this.derive(s); }
      return item;
    }
    if (method === 'DELETE') {
      if (kind === 'vendor' && this.filaments.some((f) => f.vendor?.id === id)) for (const f of this.filaments) if (f.vendor?.id === id) f.vendor = null;
      if (kind === 'filament' && this.spools.some((s) => s.filament.id === id)) throw new SpoolmanError(403, 'Filament has spools and cannot be deleted.');
      list.splice(list.indexOf(item), 1);
      if (kind === 'spool' && this.activeSpool === id) this.activeSpool = null;
      return { message: 'Success!' };
    }
    throw new SpoolmanError(405, 'Method Not Allowed');
  }
}
