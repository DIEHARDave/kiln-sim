#!/usr/bin/env python3
# Kiln simulator: the stock U1's touchscreen, from the host. The guest's
# panel is QEMU's virtio GPU (480x320) and virtio multitouch; this serves
# a page at /screen/ that shows it (/screen/snapshot: QMP screendump, PNG)
# and passes touches to it (/screen/touch: QMP input-send-event). Snapmaker's
# gui reads the touch values as pixels (the real panel's chsc6x reports
# pixels), so touches go in as pixels, not the 0-32767 QEMU scales to.
# HelixScreen (Kiln OS) goes by the panel's own range: --scale.
# usage: screen.py <qmp socket> [port] [--scale]
import json
import os
import socket
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

SCALE = '--scale' in sys.argv
if SCALE:
    sys.argv.remove('--scale')
QMP = sys.argv[1]
PORT = int(sys.argv[2]) if len(sys.argv) > 2 else 7480
W, H = 480, 320

PAGE = """<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>Snapmaker U1 screen (sim)</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
html, body { margin: 0; height: 100%; background: #000; }
img { display: block; width: 100%; height: 100%; object-fit: contain;
      touch-action: none; user-select: none; -webkit-user-drag: none; }
</style></head>
<body><img id="s" alt="The U1's screen" draggable="false">
<script>
const img = document.getElementById('s');
// a new frame as soon as the last one is in
async function next() {
  let wait = 120;
  try {
    const r = await fetch('snapshot', { cache: 'no-store', signal: AbortSignal.timeout(5000) });
    if (!r.ok) throw new Error(r.status);
    const old = img.src;
    img.src = URL.createObjectURL(await r.blob());
    if (old.startsWith('blob:')) URL.revokeObjectURL(old);
  } catch (e) { wait = 1500; }
  setTimeout(next, wait);
}
next();
// the panel's pixels under the pointer (the picture is letterboxed)
function at(e) {
  const b = img.getBoundingClientRect();
  const k = Math.min(b.width / __W__, b.height / __H__);
  const x = (e.clientX - b.left - (b.width - __W__ * k) / 2) / k;
  const y = (e.clientY - b.top - (b.height - __H__ * k) / 2) / k;
  return [Math.max(0, Math.min(__W__ - 1, Math.round(x))), Math.max(0, Math.min(__H__ - 1, Math.round(y)))];
}
let down = false, last = 0;
// in order, one at a time (a release must not pass its press)
let queue = Promise.resolve();
const send = (type, e) => {
  const [x, y] = at(e);
  queue = queue.then(() => fetch('touch', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type, x, y }) })).catch(() => {});
};
img.addEventListener('pointerdown', (e) => {
  down = true;
  send('down', e);
  try { img.setPointerCapture(e.pointerId); } catch (err) { /* moves still come while over the picture */ }
});
img.addEventListener('pointermove', (e) => {
  if (!down || performance.now() - last < 30) return;
  last = performance.now(); send('move', e);
});
const up = (e) => { if (down) { down = false; send('up', e); } };
img.addEventListener('pointerup', up);
img.addEventListener('pointercancel', up);
</script></body></html>
""".replace('__W__', str(W)).replace('__H__', str(H))


class Qmp:
    """One QMP connection, opened when needed (the guest restarts)."""

    def __init__(self, path):
        self.path = path
        self.f = None
        self.lock = threading.Lock()

    def _open(self):
        s = socket.socket(socket.AF_UNIX)
        s.settimeout(5)
        s.connect(self.path)
        self.f = s.makefile('rw')
        self.f.readline()
        self._cmd('qmp_capabilities')

    def _cmd(self, name, **args):
        msg = {'execute': name}
        if args:
            msg['arguments'] = args
        self.f.write(json.dumps(msg) + '\n')
        self.f.flush()
        while True:
            line = self.f.readline()
            if not line:
                raise OSError('QMP closed')
            r = json.loads(line)
            if 'return' in r or 'error' in r:
                return r

    def cmd(self, name, **args):
        with self.lock:
            for attempt in (0, 1):
                try:
                    if self.f is None:
                        self._open()
                    return self._cmd(name, **args)
                except (OSError, ValueError):
                    self.f = None
                    if attempt:
                        raise


qmp = Qmp(QMP)
shot_lock = threading.Lock()
shot = {'t': 0.0, 'png': b''}
SHOT = os.path.join(tempfile.gettempdir(), 'kiln-u1stock-screen-%d.png' % PORT)


def snapshot():
    with shot_lock:
        if time.monotonic() - shot['t'] > 0.08:
            r = qmp.cmd('screendump', filename=SHOT, format='png')
            if 'error' in r:
                raise OSError(r['error'].get('desc'))
            with open(SHOT, 'rb') as f:
                shot['png'] = f.read()
            shot['t'] = time.monotonic()
        return shot['png']


def mtt(kind, tid, axis='x', value=0):
    return {'type': 'mtt', 'data': {'type': kind, 'slot': 0, 'tracking-id': tid,
                                    'axis': axis, 'value': value}}


# gui polls the panel every few tens of ms: a press shorter than that (a
# mouse click's) would never be seen, so each lasts at least this long
MIN_PRESS = 0.08
pressed = {'t': 0.0}


def touch(kind, x, y):
    x = max(0, min(W - 1, int(x)))
    y = max(0, min(H - 1, int(y)))
    if SCALE:
        x, y = x * 32767 // (W - 1), y * 32767 // (H - 1)
    if kind == 'down':
        pressed['t'] = time.monotonic()
    else:
        held = time.monotonic() - pressed['t']
        if kind == 'up' and held < MIN_PRESS:
            time.sleep(MIN_PRESS - held)
    if kind == 'down':
        ev = [mtt('begin', 1), mtt('data', 1, 'x', x), mtt('data', 1, 'y', y),
              {'type': 'btn', 'data': {'down': True, 'button': 'touch'}}]
    elif kind == 'move':
        ev = [mtt('data', 1, 'x', x), mtt('data', 1, 'y', y)]
    else:
        ev = [mtt('end', -1), {'type': 'btn', 'data': {'down': False, 'button': 'touch'}}]
    return qmp.cmd('input-send-event', events=ev)


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def _send(self, code, body, ctype):
        self.send_response(code)
        self.send_header('Content-Type', ctype)
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'no-store')
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        path = self.path.split('?')[0]
        if path == '/screen':
            self.send_response(301)
            self.send_header('Location', '/screen/')
            self.end_headers()
        elif path == '/screen/':
            self._send(200, PAGE.encode(), 'text/html; charset=utf-8')
        elif path == '/screen/snapshot':
            try:
                self._send(200, snapshot(), 'image/png')
            except OSError as e:
                self._send(503, str(e).encode(), 'text/plain')
        else:
            self._send(404, b'not here', 'text/plain')

    def do_POST(self):
        if self.path.split('?')[0] != '/screen/touch':
            return self._send(404, b'not here', 'text/plain')
        try:
            n = int(self.headers.get('Content-Length') or 0)
            t = json.loads(self.rfile.read(n) or b'{}')
            r = touch(t.get('type', 'up'), t.get('x', 0), t.get('y', 0))
            self._send(200 if 'return' in r else 500, json.dumps(r).encode(), 'application/json')
        except (OSError, ValueError) as e:
            self._send(503, str(e).encode(), 'text/plain')


ThreadingHTTPServer.daemon_threads = True
ThreadingHTTPServer(('127.0.0.1', PORT), Handler).serve_forever()
