#!/usr/bin/env python3
# The printer's screen, on its host (this container, as HelixScreen runs
# on the printer's own host beside Moonraker): one HelixScreen at a time,
# the one the page's printer and Kiln OS build have, so its load is the
# host's (server/limits.py limits this container as the printer's host)
# and the page's Host load card sees each process.
#
# Each Kiln OS HelixScreen build is in the image (Dockerfile: /opt/helix/
# <image>/, from server/helix-vendored.sh's images); its settings are kept
# per printer in /data/helix/<printer>/ (this container's volume). It
# serves its Screen Sharing page on :7130, the page frames it.
#
# GET  /screen   {"printer", "build", "running", "pid", "since"}
# POST /screen   {"printer": "ad5x", "build": "release" | "dev" | "off",
#                 "tz": "America/Denver"}: that printer's HelixScreen, the
#                 one running before stopped first; "off" stops it
# GET  /procs    each process of the host: CPU (% of one of this server's
#                cores, over the last half second) and memory (RSS, MB)
#
# This file may be distributed under the terms of the GNU GPLv3 license.

import json
import os
import re
import shutil
import signal
import subprocess
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import origins

PORT = int(os.environ.get('SCREEN_PORT', '7139'))
MOONRAKER = os.environ.get('SCREEN_MOONRAKER', 'ws://127.0.0.1:7125')
IMAGES = '/opt/helix'
DATA = '/data/helix'

# The printers' screens: the Kiln OS HelixScreen build each image has (the
# release and the development branch pin the same HelixScreen, so one
# build serves both), its panel, and the printer HelixScreen is set to
# (printer_database.json's name: with its setup done it never detects one)
PRINTERS = {
    'flsunt1': {'image': 'kiln-flsun', 'size': '480x272',
                'type': 'FLSUN T1 Pro', 'name': 'FLSun T1 (sim)'},
    'flsunv400': {'image': 'kiln-flsun', 'size': '1024x600',
                  'type': 'FLSUN V400', 'name': 'FLSun V400 (sim)'},
    'creator5pro': {'image': 'kiln-c5', 'size': '800x480',
                    'type': 'FlashForge Creator 5 Pro', 'name': 'Flashforge Creator 5 Pro (sim)'},
    'ad5x': {'image': 'kiln-ad5x', 'size': '800x480',
             'type': 'FlashForge Adventurer 5X', 'name': 'Flashforge AD5X (sim)'},
    'u1': {'image': 'kiln-u1', 'size': '480x320',
           'type': 'Snapmaker U1', 'name': 'Snapmaker U1 (sim)'},
}
BUILDS = ('release', 'dev')

_lock = threading.Lock()
_cur = {'printer': None, 'build': 'off', 'proc': None, 'since': None}


def settings_for(printer, tz):
    '''Its config folder, with the settings it starts on: Screen Sharing on
    (the home-server seed's), the setup done, this printer, the page's
    time zone'''
    p = PRINTERS[printer]
    cfg = os.path.join(DATA, printer)
    os.makedirs(cfg, exist_ok=True)
    f = os.path.join(cfg, 'settings.json')
    if not os.path.exists(f):
        shutil.copy(os.path.join(IMAGES, p['image'], 'homeserver-settings.json'), f)
    with open(f) as fh:
        s = json.load(fh)
    d = s.setdefault('printers', {}).setdefault('default', {})
    d['type'] = p['type']
    d['printer_name'] = p['name']
    d['printer_image'] = None
    if tz:
        s.setdefault('display', {})['timezone'] = tz
    with open(f + '.new', 'w') as fh:
        json.dump(s, fh, indent=2)
    os.replace(f + '.new', f)
    # a start counted and never cleared (a stop is a kill here) puts it
    # in safe mode after three
    for n in ('.crash_restart_count', 'safe_mode.flag'):
        try:
            os.unlink(os.path.join(cfg, n))
        except OSError:
            pass
    return cfg


def stop():
    proc = _cur['proc']
    _cur.update(proc=None, printer=None, build='off', since=None)
    if not proc or proc.poll() is not None:
        return
    proc.send_signal(signal.SIGTERM)
    try:
        proc.wait(5)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.wait(5)


def start(printer, build, tz):
    stop()
    p = PRINTERS[printer]
    root = os.path.join(IMAGES, p['image'])
    cfg = settings_for(printer, tz)
    # each build is the image's, pinned: no update check
    env = dict(os.environ, HELIX_DATA_DIR=root, HELIX_CONFIG_DIR=cfg, HOME=cfg,
               SDL_VIDEODRIVER='dummy', SDL_AUDIODRIVER='dummy', HELIX_DISABLE_AUTO_UPDATES='1')
    log = open(os.path.join(cfg, 'helix-screen.log'), 'ab')
    proc = subprocess.Popen(
        [os.path.join(root, 'bin', 'helix-screen'), '--skip-wizard', '--moonraker', MOONRAKER, '-s', p['size']],
        cwd=root, env=env, stdout=log, stderr=subprocess.STDOUT, start_new_session=True)
    _cur.update(proc=proc, printer=printer, build=build, since=time.time())
    with open(os.path.join(DATA, 'current.json'), 'w') as fh:
        json.dump({'printer': printer, 'build': build, 'tz': tz}, fh)


def state():
    proc = _cur['proc']
    return {'printer': _cur['printer'], 'build': _cur['build'],
            'running': bool(proc and proc.poll() is None),
            'pid': proc.pid if proc else None, 'since': _cur['since']}


# --- the host's processes ---------------------------------------------------
HZ = os.sysconf('SC_CLK_TCK')
PAGE_MB = os.sysconf('SC_PAGE_SIZE') / 2**20


def _procs():
    out = {}
    for pid in os.listdir('/proc'):
        if not pid.isdigit():
            continue
        try:
            with open('/proc/%s/stat' % pid) as f:
                st = f.read()
            with open('/proc/%s/cmdline' % pid, 'rb') as f:
                cmd = f.read().split(b'\0')
        except OSError:
            continue
        rest = st[st.rindex(')') + 2:].split()
        out[int(pid)] = (int(rest[11]) + int(rest[12]), int(rest[21]) * PAGE_MB, cmd)


    return out


def name_of(cmd):
    args = [c.decode(errors='replace') for c in cmd if c]
    if not args:
        return None
    exe = os.path.basename(args[0])
    if exe == 'helix-screen':
        return 'HelixScreen'
    if exe.startswith('python'):
        if '-m' in args and 'moonraker' in args:
            return 'Moonraker'
        for a in args[1:]:
            if a.endswith('.py'):
                return {'bridge.py': 'bridge', 'screend.py': 'screen control',
                        'sleighd_sim.py': 'Sleigh helper', 'camera.py': 'camera'}.get(os.path.basename(a), os.path.basename(a))
    if exe.startswith('sleigh'):
        return 'Sleigh the Demons'
    return exe


def procs():
    a, t0 = _procs(), time.monotonic()
    time.sleep(0.5)
    b, t1 = _procs(), time.monotonic()
    rows = {}
    for pid, (ticks, rss, cmd) in b.items():
        n = name_of(cmd)
        if not n:
            continue
        before = a.get(pid, (ticks, 0, None))[0]
        cpu = (ticks - before) / HZ / (t1 - t0) * 100
        r = rows.setdefault(n, {'name': n, 'cpu_pct': 0.0, 'memory_mb': 0.0, 'count': 0})
        r['cpu_pct'] += cpu
        r['memory_mb'] += rss
        r['count'] += 1
    for r in rows.values():
        r['cpu_pct'] = round(r['cpu_pct'], 1)
        r['memory_mb'] = round(r['memory_mb'], 1)
    return sorted(rows.values(), key=lambda r: -r['memory_mb'])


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
        # the sim's own page, not another site open in a browser here
        if origins.allowed(self.headers.get('Origin'), self.headers.get('Host')):
            return True
        self._send(403, {'error': "not from the sim's page"})
        return False

    def do_GET(self):
        if not self._allowed():
            return
        if self.path.startswith('/screen'):
            with _lock:
                return self._send(200, state())
        if self.path.startswith('/procs'):
            return self._send(200, {'procs': procs()})
        self._send(404, {'error': 'not found'})

    def do_POST(self):
        if not self._allowed():
            return
        if not self.path.startswith('/screen'):
            return self._send(404, {'error': 'not found'})
        try:
            n = int(self.headers.get('Content-Length') or 0)
            q = json.loads(self.rfile.read(n) or b'{}')
            printer, build = q.get('printer'), q.get('build')
            tz = str(q.get('tz') or '')
            if tz and not re.fullmatch(r'[A-Za-z_]+(/[A-Za-z0-9_+-]+)*', tz):
                return self._send(400, {'error': 'tz: an IANA time zone'})
            with _lock:
                if build == 'off':
                    stop()
                    return self._send(200, state())
                if printer not in PRINTERS or build not in BUILDS:
                    return self._send(400, {'error': 'printer: one of %s; build: %s or off'
                                           % (', '.join(PRINTERS), ', '.join(BUILDS))})
                if not os.path.exists(os.path.join(IMAGES, PRINTERS[printer]['image'], 'bin', 'helix-screen')):
                    return self._send(404, {'error': '%s: no %s build here' % (printer, PRINTERS[printer]['image'])})
                s = state()
                # the same screen already up: left running (a page reload)
                if not (s['running'] and s['printer'] == printer and s['build'] == build):
                    start(printer, build, tz)
                return self._send(200, state())
        except Exception as e:
            self._send(500, {'error': str(e)})

    def log_message(self, fmt, *args):
        pass


def reap():
    '''A screen that dies is started again, as the printer's would be'''
    while True:
        time.sleep(3)
        with _lock:
            proc = _cur['proc']
            if proc and proc.poll() is not None and _cur['printer']:
                print('screend: %s exited %s, starting it again' % (_cur['printer'], proc.returncode), flush=True)
                try:
                    with open(os.path.join(DATA, 'current.json')) as fh:
                        tz = json.load(fh).get('tz', '')
                except (OSError, ValueError):
                    tz = ''
                start(_cur['printer'], _cur['build'], tz)


if __name__ == '__main__':
    os.makedirs(DATA, exist_ok=True)
    # the last screen, again (the host restarted: the printer boots into it)
    try:
        with open(os.path.join(DATA, 'current.json')) as fh:
            last = json.load(fh)
        if last.get('printer') in PRINTERS and last.get('build') in BUILDS:
            start(last['printer'], last['build'], last.get('tz', ''))
    except (OSError, ValueError):
        pass
    except Exception as e:
        print('screend: not started again:', e, flush=True)
    threading.Thread(target=reap, daemon=True).start()
    ThreadingHTTPServer(('0.0.0.0', PORT), Handler).serve_forever()
