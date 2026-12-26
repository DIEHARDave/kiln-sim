#!/usr/bin/env python3
# The printer's host, on the sim's containers (server/README.md): CPU and
# memory limits that make Moonraker and HelixScreen as slow and as small
# as on the printer, so a plugin that strains the printer strains them
# here too, and their load to watch (the page's Host load card).
#
# The limits are Docker's (the Engine API on its socket, a container's
# update: live, no restart). Only the kiln-sim containers are touched.
#
# GET  /limits        the host chosen, the hosts, each container's limits
# POST /limits        {"host": "off" | "t1" | "v400"}: apply that host
# POST /power         {"on": true | false}: start or kill the containers
# GET  /stats[?names=a,b] each container's CPU (% of one of this server's
#                     cores, and of its limit) and memory (MB, and limit)
#
# Only the sim's own page may ask (origins.py), not another site open in a
# browser on this machine.
#
# This file may be distributed under the terms of the GNU GPLv3 license.

import http.client
import json
import os
import re
import socket
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import origins

SOCK = os.environ.get('DOCKER_SOCK', '/var/run/docker.sock')
PORT = int(os.environ.get('LIMITS_PORT', '7128'))
# the stack's containers (docker-compose.yml's KS_PREFIX: kiln-sim- for the
# page's, another for a second stack such as the tests'); the page names
# them kiln-sim-*, so /stats takes and gives those names
PREFIX = os.environ.get('KS_PREFIX', 'kiln-sim-')
PAGE = 'kiln-sim-'
PROJECT = os.environ.get('KS_PROJECT', 'kiln-sim-helix')
LABEL = 'com.docker.compose.project'


def ours(name, labels):
    return (name.startswith(PREFIX) and name != PREFIX + 'limits'
            and (labels or {}).get(LABEL, PROJECT) == PROJECT)


def to_stack(name):
    return PREFIX + name[len(PAGE):] if name.startswith(PAGE) else name


def to_page(name):
    return PAGE + name[len(PREFIX):] if name.startswith(PREFIX) else name
STATE = os.environ.get('LIMITS_STATE', '/state/limits.json')

# The printers' hosts, measured on the printers running Kiln OS (idle,
# 2026-12-21) against this server (ai-apps, Xeon E5-2699 v4). Per core
# the T1 runs Python (a loop, JSON) 14.5x slower and native code (md5)
# 2.8x; the V400 10.4x and 1.8x. Each container's CPUs, though, are set
# by what it does on the printer: Moonraker is one Python process (one
# core at a time, the GIL), so its share is calibrated on Moonraker's own
# requests (/server/config, /server/info: median and p90 within ~15% of
# the printer's); HelixScreen, native, draws on up to two cores, each
# that much slower. Memory: what was free with klippy, Moonraker and
# HelixScreen running, plus what this one used there. No swap.
HOSTS = {
    't1': {
        'name': 'FLSun T1 (RV1109, 2x Cortex-A7 1.5 GHz, 1 GB)',
        'cores': 2, 'cpus': {'moonraker': 0.138, 'helix': 2 / 2.8},
        'free_mb': 871, 'rss_mb': {'moonraker': 50, 'helix': 30},
    },
    'v400': {
        'name': 'FLSun V400 (Speeder Pad, 4x Cortex-A7 1.5 GHz, 1 GB)',
        'cores': 4, 'cpus': {'moonraker': 0.19, 'helix': 2 / 1.8},
        'free_mb': 835, 'rss_mb': {'moonraker': 35, 'helix': 30},
    },
}


class _Unix(http.client.HTTPConnection):
    def __init__(self):
        super().__init__('docker')

    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.connect(SOCK)


def docker(method, path, body=None):
    c = _Unix()
    try:
        c.request(method, path, body=None if body is None else json.dumps(body),
                  headers={'Content-Type': 'application/json'})
        r = c.getresponse()
        data = r.read()
        return r.status, (json.loads(data) if data else None)
    finally:
        c.close()


def containers():
    """The kiln-sim containers that run: name -> its role"""
    _, cs = docker('GET', '/containers/json')
    out = {}
    for c in cs or []:
        name = c['Names'][0].lstrip('/')
        if not ours(name, c.get('Labels')):
            continue
        out[name] = role_of(name)
    return out


def role_of(name):
    '''What a container is on the printer. The camera (camera.py) stands in
    for ustreamer, on frames the page renders: its load isn't the printer's,
    so it has no limits'''
    return next((r for r in ('moonraker', 'camera') if r in name), 'helix')


def put_file(name, folder, filename, text):
    '''A small file into a container (Docker's archive API: a tar)'''
    import io
    import tarfile
    buf = io.BytesIO()
    data = text.encode()
    with tarfile.open(fileobj=buf, mode='w') as t:
        info = tarfile.TarInfo(filename)
        info.size, info.mode = len(data), 0o644
        t.addfile(info, io.BytesIO(data))
    c = _Unix()
    try:
        c.request('PUT', '/containers/%s/archive?path=%s' % (name, folder),
                  body=buf.getvalue(), headers={'Content-Type': 'application/x-tar'})
        r = c.getresponse()
        r.read()
        if r.status != 200:
            raise RuntimeError('%s: %s' % (name, r.status))
    finally:
        c.close()


def all_containers():
    '''This stack's containers, running or not (power: stopped ones too)'''
    _, cs = docker('GET', '/containers/json?all=1')
    return [c['Names'][0].lstrip('/') for c in cs or []
            if ours(c['Names'][0].lstrip('/'), c.get('Labels'))]


def server():
    _, info = docker('GET', '/info')
    return {'cpus': info['NCPU'], 'mem': info['MemTotal']}


def limits_for(host, role):
    """(CPUs, cpuset, memory bytes) for a container in this role on host.
    The host's container runs Moonraker and the screen (screend.py), as the
    printer's host does: its share is both's, its memory what was free
    with both running plus what both used"""
    srv = server()
    if host == 'off':
        # Docker can't take a limit away: the whole server is no limit
        return srv['cpus'], '0-%d' % (srv['cpus'] - 1), srv['mem']
    h = HOSTS[host]
    cores = min(h['cores'], srv['cpus'])
    roles = ('moonraker', 'helix') if role == 'moonraker' else (role,)
    mem = (h['free_mb'] + sum(h['rss_mb'][r] for r in roles)) << 20
    return round(sum(h['cpus'][r] for r in roles), 3), '0-%d' % (cores - 1), mem


def cfs(cpus):
    '''The CPU limit as a CFS quota and period. A short period, so the work
    is spread as on a slower core: with Docker's 100 ms a request of a few
    ms runs at full speed before the quota bites, and only the slow tail
    shows it. The kernel's smallest quota is 1 ms: under one CPU that is
    the quota, the period longer.'''
    if cpus < 1:
        return {'CpuQuota': 1000, 'CpuPeriod': int(round(1000 / cpus))}
    return {'CpuQuota': int(cpus * 10000), 'CpuPeriod': 10000}


_lock = threading.Lock()
_state = {'host': 'off'}


def load_state():
    try:
        with open(STATE) as f:
            saved = json.load(f)
        host = saved.get('host', 'off')
        if host in HOSTS or host == 'off':
            _state['host'] = host
    except (OSError, ValueError):
        pass


def save_state():
    try:
        os.makedirs(os.path.dirname(STATE), exist_ok=True)
        with open(STATE, 'w') as f:
            json.dump(_state, f)
    except OSError:
        pass


def apply(host, only=None):
    applied = {}
    for name, role in containers().items():
        if role == 'camera' or (only and name != only):
            continue
        cpus, cpuset, mem = limits_for(host, role)
        status, res = docker('POST', '/containers/%s/update' % name, {
            **cfs(cpus), 'CpusetCpus': cpuset,
            'Memory': mem, 'MemorySwap': mem,  # no swap: the printers have none
        })
        applied[name] = ({'cpus': cpus, 'memory_mb': mem >> 20} if status == 200
                         else {'error': (res or {}).get('message', status)})
    _state['host'] = host
    save_state()
    return applied


def cpus_of(hc):
    if hc.get('CpuQuota', 0) > 0 and hc.get('CpuPeriod', 0) > 0:
        return round(hc['CpuQuota'] / hc['CpuPeriod'], 3)
    return hc.get('NanoCpus', 0) / 1e9 or server()['cpus']


def watch():
    '''A kiln-sim container that starts (recreated, restarted) gets the host's
    limits again: a new container has none'''
    import urllib.parse
    q = urllib.parse.quote(json.dumps({'type': ['container'], 'event': ['start']}))
    while True:
        try:
            c = _Unix()
            c.request('GET', '/events?filters=' + q)
            r = c.getresponse()
            while True:
                line = r.readline()
                if not line:
                    break
                ev = json.loads(line)
                attrs = ev.get('Actor', {}).get('Attributes', {})
                name = attrs.get('name', '')
                if ours(name, attrs):
                    with _lock:
                        apply(_state['host'], only=name)
        except Exception as e:
            print('limits: events:', e, flush=True)
        import time
        time.sleep(5)


def current():
    out = {}
    for name, role in containers().items():
        _, c = docker('GET', '/containers/%s/json' % name)
        hc = c['HostConfig']
        out[name] = {'role': role, 'cpus': cpus_of(hc),
                     'memory_mb': hc['Memory'] >> 20}
    return out


def stats(names=None):
    '''The containers' load (`names`: only those), sampled side by side:
    Docker's one-shot stats take about a second each'''
    from concurrent.futures import ThreadPoolExecutor
    names = names and [to_stack(n) for n in names]
    cs = {n: r for n, r in containers().items() if not names or n in names}
    with ThreadPoolExecutor(max_workers=len(cs) or 1) as ex:
        got = dict(zip(cs, ex.map(one_stat, cs.items())))
    return {to_page(n): s for n, s in got.items() if s}


def one_stat(item):
    name, role = item
    if True:
        status, s = docker('GET', '/containers/%s/stats?stream=false' % name)
        if status != 200:
            return None
        cpu, pre = s['cpu_stats'], s['precpu_stats']
        d_cpu = cpu['cpu_usage']['total_usage'] - pre['cpu_usage']['total_usage']
        d_sys = cpu.get('system_cpu_usage', 0) - pre.get('system_cpu_usage', 0)
        n = cpu.get('online_cpus') or 1
        # % of one of this server's cores
        pct = d_cpu / d_sys * n * 100 if d_sys > 0 else 0.0
        mem = s['memory_stats']
        used = mem.get('usage', 0) - mem.get('stats', {}).get('inactive_file', 0)
        _, c = docker('GET', '/containers/%s/json' % name)
        lim_cpus = cpus_of(c['HostConfig'])
        return {
            'role': role, 'cpu_pct': round(pct, 1),
            'cpu_of_limit': round(pct / (lim_cpus * 100) * 100, 1) if lim_cpus else None,
            'memory_mb': round(used / 2**20, 1),
            'memory_limit_mb': mem.get('limit', 0) >> 20,
            'cpus': lim_cpus,
        }


class Handler(BaseHTTPRequestHandler):
    def _send(self, code, body):
        data = json.dumps(body).encode()
        self.send_response(code)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(data)))
        self.send_header('Cache-Control', 'no-store')
        self.end_headers()
        self.wfile.write(data)

    def _allowed(self):
        if origins.allowed(self.headers.get('Origin'), self.headers.get('Host')):
            return True
        self._send(403, {'error': "not from the sim's page"})
        return False

    def _body(self):
        '''The request's JSON object; None (answered 400) if it isn't one'''
        try:
            body = json.loads(self.rfile.read(int(self.headers.get('Content-Length') or 0)))
        except ValueError:
            body = None
        if not isinstance(body, dict):
            self._send(400, {'error': 'a JSON object, please'})
            return None
        return body

    def do_GET(self):
        if not self._allowed():
            return
        try:
            if self.path.startswith('/limits'):
                return self._send(200, {
                    'host': _state['host'],
                    'hosts': {k: v['name'] for k, v in HOSTS.items()},
                    'containers': current()})
            if self.path.startswith('/stats'):
                from urllib.parse import parse_qs, urlparse
                q = parse_qs(urlparse(self.path).query).get('names')
                load = stats(set(q[0].split(',')) if q else None)
                return self._send(200, {'host': _state['host'], 'containers': load})
            self._send(404, {'error': 'not found'})
        except Exception as e:  # Docker not reachable, a container gone
            self._send(500, {'error': str(e)})

    def do_POST(self):
        if not self._allowed():
            return
        if self.path.startswith('/power'):
            return self._power()
        if not self.path.startswith('/limits'):
            return self._send(404, {'error': 'not found'})
        try:
            body = self._body()
            if body is None:
                return
            host = body.get('host')
            if host != 'off' and host not in HOSTS:
                return self._send(400, {'error': 'host: off or one of %s' % ', '.join(HOSTS)})
            with _lock:
                applied = apply(host)
            self._send(200, {'host': host, 'containers': applied})
        except Exception as e:
            self._send(500, {'error': str(e)})

    def _power(self):
        '''The printer's power (the page's power button): off stops its
        host's containers, Moonraker and the screens, as a power cut takes
        the host down; on starts them (HelixScreen boots again)'''
        try:
            body = self._body()
            if body is None:
                return
            on = body.get('on')
            if not isinstance(on, bool):
                return self._send(400, {'error': 'on: true or false'})
            # Moonraker on first and off last: the camera is in its network
            names = sorted(all_containers(), key=lambda n: (role_of(n) != 'moonraker', n),
                           reverse=not on)
            for name in names:
                docker('POST', '/containers/%s/%s' % (name, 'start' if on else 'kill'))
            self._send(200, {'on': on, 'containers': names})
        except Exception as e:
            self._send(500, {'error': str(e)})

    def log_message(self, fmt, *args):
        pass


if __name__ == '__main__':
    load_state()
    # the last host chosen, again (containers recreated since lose theirs)
    try:
        apply(_state['host'])
    except Exception as e:
        print('limits: not applied at start:', e, flush=True)
    threading.Thread(target=watch, daemon=True).start()
    ThreadingHTTPServer(('0.0.0.0', PORT), Handler).serve_forever()
