// The printer's host on server/'s containers (server/limits.py, at
// /kiln-limits/ on the page's server): which host's CPU and memory limits
// Moonraker and HelixScreen run under (off, or a printer's), and their
// load against those limits: the Host load card.
//
// This file may be distributed under the terms of the GNU GPLv3 license.

import type { Card } from './cards';

export interface HostLimits {
  host: string;                       // 'off' or a key of hosts
  hosts: Record<string, string>;      // key -> the host's description
}

interface Stat {
  role: 'moonraker' | 'helix';
  cpu_pct: number;                    // % of one of the server's cores
  cpu_of_limit: number | null;        // % of its limit
  memory_mb: number;
  memory_limit_mb: number;
}

const BASE = '/kiln-limits/';

/** The limits service's state, or null when it isn't running */
export async function getLimits(): Promise<HostLimits | null> {
  try {
    const r = await fetch(BASE + 'limits', { cache: 'no-store' });
    return r.ok ? ((await r.json()) as HostLimits) : null;
  } catch {
    return null;
  }
}

/** The containers under another host's limits (live: nothing restarts) */
export async function setHost(host: string): Promise<void> {
  const r = await fetch(BASE + 'limits', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ host }),
  });
  if (!r.ok) throw new Error(`limits: ${r.status} ${await r.text()}`);
}

/**
 * The Host load card: Moonraker and the HelixScreen the bezel shows (its
 * container, from `helixContainer`), their CPU against their limit and
 * their memory, every 2 s while the card is open
 */
export function hostLoadCard(card: Card, helixContainer: () => string, hostName: () => string): void {
  const table = document.createElement('div');
  table.className = 'host-load';
  card.body.appendChild(table);
  const row = (label: string, s: Stat | undefined) => {
    if (!s) return `<div class="hl-row"><span class="hl-name">${label}</span><span class="hl-none">not running</span></div>`;
    const of = s.cpu_of_limit ?? s.cpu_pct;
    const hot = of >= 90 ? ' hot' : of >= 60 ? ' warm' : '';
    const memOf = s.memory_limit_mb ? (s.memory_mb / s.memory_limit_mb) * 100 : 0;
    return `<div class="hl-row">
      <span class="hl-name">${label}</span>
      <span class="hl-bar${hot}" title="CPU: ${s.cpu_pct.toFixed(1)}% of one of this server's cores"><i style="width:${Math.min(100, of).toFixed(0)}%"></i></span>
      <b>${of.toFixed(0)}% CPU</b>
      <span class="hl-bar${memOf >= 90 ? ' hot' : ''}" title="Memory: of its limit"><i style="width:${Math.min(100, memOf).toFixed(0)}%"></i></span>
      <b>${s.memory_mb.toFixed(0)} MB</b><small>of ${s.memory_limit_mb >= 16384 ? 'the server' : `${s.memory_limit_mb} MB`}</small>
    </div>`;
  };
  let busy = false;
  const tick = async () => {
    if (busy || card.root.classList.contains('folded') || card.root.hidden) return;
    busy = true;
    try {
      const helix = helixContainer();
      const r = await fetch(`${BASE}stats?names=kiln-sim-moonraker,${helix}`, { cache: 'no-store' });
      if (!r.ok) throw new Error(String(r.status));
      const d = (await r.json()) as { host: string; containers: Record<string, Stat> };
      const c = d.containers;
      table.innerHTML = row('Moonraker', c['kiln-sim-moonraker']) + row('HelixScreen', c[helix])
        + `<p class="hl-note">${d.host === 'off'
          ? 'No host limits: the containers have this whole server. CPU is % of one of its cores.'
          : `Limited as on the ${hostName()}: CPU is % of what that host gives it.`}</p>`;
      card.setStatus(d.host === 'off' ? 'no limits' : `${hostName()}`);
    } catch (e) {
      table.innerHTML = `<p class="hl-note">No load from the limits service (${e}).</p>`;
    } finally {
      busy = false;
    }
  };
  void tick();
  setInterval(() => void tick(), 2000);
}
