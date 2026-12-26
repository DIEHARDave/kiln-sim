#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
# Kiln simulator: the emulated Sovol M1D's touchscreen. The printer's own
# programs (/opt/sovol_app and /opt/sovol_ui, arm64) run unchanged under
# qemu-aarch64 in a view of the printer's root file system that has the
# panel's drivers from m1dscreen/ (panel.c, gpu.c). This starts them, shows
# what is on the panel and passes touches to it.
#
# They have no network but the printer's Moonraker: sovol_app would register
# this printer at Sovol's servers and look for updates there.
#
# m1dpanel.py RUN_DIR PORT MOONRAKER_PORT -- BWRAP ARGS...
#   (m1drun.sh has the bwrap command; RUN_DIR/screen holds the panel)
# m1dpanel.py RUN_DIR PORT vm
#   The programs run in the printer's VM (server/m1dstock/), which has fb0 as
#   a PCI device's memory and the touches on a virtio port.
#   GET  /screen/           a page with the panel, to see and touch
#   GET  /screen/snapshot   the panel now (PNG)
#   POST /screen/touch      {"type": "down"|"move"|"up", "x", "y"}, of 854x480
#   GET  /screen/state      {"frames", "backlight", "running"}
#
# This file may be distributed under the terms of the GNU GPLv3 license.
import json, mmap, os, signal, socket, struct, subprocess, sys, threading, time, zlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

W, H, PAGES = 480, 854, 2       # (the panel is mounted turned a quarter)
MEM = W * H * PAGES * 4         # panel.c: the picture, then struct shown
FB_SIZE = 4 << 20               # (a power of two, for the VM)
SHOWN = struct.Struct('=IIII')
LIT = 0x1ff                     # port H, pin 3: the backlight

PAGE = """<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>Sovol M1D screen (sim)</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
html, body { margin: 0; height: 100%; background: #000; }
img { display: block; width: 100%; height: 100%; object-fit: contain;
      touch-action: none; user-select: none; -webkit-user-drag: none; }
</style></head>
<body><img id="s" alt="The M1D's screen" draggable="false">
<script>
const img = document.getElementById('s'), W = __W__, H = __H__;
let tag = '';
// a new picture as soon as the last one is in, if the panel changed
async function next() {
  let wait = 60;
  try {
    const r = await fetch('snapshot', { cache: 'no-store', headers: tag ? { 'If-None-Match': tag } : {},
      signal: AbortSignal.timeout(5000) });
    if (r.status === 200) {
      tag = r.headers.get('ETag') || '';
      const old = img.src;
      img.src = URL.createObjectURL(await r.blob());
      if (old.startsWith('blob:')) URL.revokeObjectURL(old);
    } else if (r.status !== 304) throw new Error(r.status);
  } catch (e) { wait = 1500; }
  setTimeout(next, wait);
}
next();
// the panel's pixels under the pointer (the picture is letterboxed)
function at(e) {
  const b = img.getBoundingClientRect();
  const k = Math.min(b.width / W, b.height / H);
  const x = (e.clientX - b.left - (b.width - W * k) / 2) / k;
  const y = (e.clientY - b.top - (b.height - H * k) / 2) / k;
  return [Math.max(0, Math.min(W - 1, Math.round(x))), Math.max(0, Math.min(H - 1, Math.round(y)))];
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
""".replace('__W__', str(H)).replace('__H__', str(W))


class Panel:
    def __init__(self, d, vm=None):
        os.makedirs(d, exist_ok=True)
        fb = os.path.join(d, 'fb0')
        self.vm = vm
        if not vm or not os.path.exists(fb) or os.path.getsize(fb) != FB_SIZE:
            with open(fb, 'wb') as f:
                f.truncate(FB_SIZE)
        with open(fb, 'r+b') as f:
            self.mem = mmap.mmap(f.fileno(), 0)
        SHOWN.pack_into(self.mem, MEM, 0, 0, LIT, 0)
        self.lock = threading.Lock()
        self.png = (None, b'')
        self.down_at = 0.0
        if vm:
            return
        touch = os.path.join(d, 'touch')
        if os.path.exists(touch):
            os.unlink(touch)
        os.mkfifo(touch)
        # (both ends: a write never waits for the screen's program)
        self.touch_fd = os.open(touch, os.O_RDWR | os.O_NONBLOCK)

    def shown(self):
        return SHOWN.unpack_from(self.mem, MEM)

    def lit(self):
        _, _, porth, blank = self.shown()
        return bool(porth & 8) and not blank

    def snapshot(self):
        with self.lock:
            tag = '"%d-%d-%d-%d"' % self.shown()
            # (a program that draws without a pan, or none yet: always sent)
            if self.png[0] != tag or self.shown()[1] == 0:
                self.png = (tag, self._png())
            return self.png

    def _png(self):
        yoff = self.shown()[0]
        n = W * H * 4
        a = self.mem[yoff * W * 4:yoff * W * 4 + n]
        rgb = bytearray(W * H * 3)
        if self.lit():
            rgb[0::3], rgb[1::3], rgb[2::3] = a[2::4], a[1::4], a[0::4]
        # upright, as one looks at the printer: the panel's columns, last
        # row first, are the rows
        rows = []
        for x in range(W):
            row = bytearray(H * 3)
            for c in range(3):
                row[c::3] = rgb[x * 3 + c::W * 3][::-1]
            rows.append(b'\0' + row)
        rows = b''.join(rows)

        def chunk(kind, body):
            return (struct.pack('>I', len(body)) + kind + body
                    + struct.pack('>I', zlib.crc32(kind + body)))
        return (b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', H, W, 8, 2, 0, 0, 0))
                + chunk(b'IDAT', zlib.compress(rows, 1)) + chunk(b'IEND', b''))

    def touch(self, kind, x, y):
        # as the gt9xx driver without slots reports a finger
        x, y = max(0, min(W - 1, int(y))), H - 1 - max(0, min(H - 1, int(x)))
        if kind == 'down':
            self.down_at = time.monotonic()
        elif kind == 'up':      # a click shorter than the panel's scans
            time.sleep(max(0.0, self.down_at + 0.08 - time.monotonic()))
        if kind == 'up':
            ev = [(1, 0x14a, 0), (0, 2, 0), (0, 0, 0)]
        else:
            ev = [(1, 0x14a, 1), (3, 0x35, x), (3, 0x36, y), (3, 0x30, 40), (3, 0x32, 40),
                  (3, 0x39, 0), (0, 2, 0), (0, 0, 0)]
        t = time.time()
        ev = b''.join(struct.pack('<qqHHi', int(t), int(t % 1 * 1e6), *e) for e in ev)
        if not self.vm:
            os.write(self.touch_fd, ev)
            return
        with self.lock:
            if self.vm is True or not self._to_vm(ev):
                self.vm = socket.socket(socket.AF_UNIX)
                self.vm.connect(self.touch_path)
                self._to_vm(ev)

    def _to_vm(self, ev):
        try:
            self.vm.sendall(ev)
            return True
        except OSError:
            return False


def listener_in(pid, port):
    # a socket listening on 127.0.0.1:port in that process's network, made
    # by a child that joins it, for this process to serve
    ours, theirs = socket.socketpair()
    child = os.fork()
    if child == 0:
        try:
            for ns, flag in (('user', os.CLONE_NEWUSER), ('net', os.CLONE_NEWNET)):
                fd = os.open('/proc/%d/ns/%s' % (pid, ns), os.O_RDONLY)
                os.setns(fd, flag)
            s = socket.socket()
            s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            s.bind(('127.0.0.1', port))
            s.listen(16)
            socket.send_fds(theirs, [b'k'], [s.fileno()])
            os._exit(0)
        except BaseException as e:
            sys.stderr.write('m1dpanel: the screen\'s network: %r\n' % (e,))
            os._exit(1)
    theirs.close()
    os.waitpid(child, 0)
    _, fds, _, _ = socket.recv_fds(ours, 1, 1)
    ours.close()
    if not fds:
        raise OSError("no way from the screen to Moonraker")
    return socket.socket(fileno=fds[0])


def serve(listener, port):
    def pipe(a, b):
        try:
            while True:
                d = a.recv(65536)
                if not d:
                    break
                b.sendall(d)
        except OSError:
            pass
        for s in (a, b):
            try:
                s.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
    while True:
        try:
            c, _ = listener.accept()
        except OSError:
            return
        try:
            up = socket.create_connection(('127.0.0.1', port), 5)
            up.settimeout(None)
        except OSError:
            c.close()
            continue
        for a, b in ((c, up), (up, c)):
            threading.Thread(target=pipe, args=(a, b), daemon=True).start()


def start(bwrap, moonraker):
    info_r, info_w = os.pipe()
    go_r, go_w = os.pipe()
    proc = subprocess.Popen([bwrap[0], '--info-fd', str(info_w), '--block-fd', str(go_r)] + bwrap[1:],
                            pass_fds=(info_w, go_r), stdin=subprocess.DEVNULL)
    os.close(info_w)
    os.close(go_r)
    with os.fdopen(info_r) as f:
        pid = json.load(f)['child-pid']
    # (before any thread: the child that joins the network is a fork)
    listener = listener_in(pid, moonraker)
    os.write(go_w, b'g')
    os.close(go_w)
    threading.Thread(target=serve, args=(listener, moonraker), daemon=True).start()
    return proc


def main():
    run, port = sys.argv[1], int(sys.argv[2])
    vm = sys.argv[3] == 'vm'
    panel = Panel(os.path.join(run, 'screen'), vm)
    panel.touch_path = os.path.join(run, 'system-touch.sock')
    proc = None if vm else start(sys.argv[sys.argv.index('--') + 1:], int(sys.argv[3]))

    def alive():
        return os.path.exists(panel.touch_path) if vm else proc.poll() is None

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def _send(self, code, body=b'', ctype='application/json', **headers):
            self.send_response(code)
            self.send_header('Content-Type', ctype)
            self.send_header('Content-Length', str(len(body)))
            self.send_header('Cache-Control', 'no-store')
            for k, v in headers.items():
                self.send_header(k, v)
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            path = self.path.split('?')[0]
            if path in ('/', '/screen'):
                self._send(302, Location='/screen/')
            elif path == '/screen/':
                self._send(200, PAGE.encode(), 'text/html; charset=utf-8')
            elif path == '/screen/snapshot':
                tag, png = panel.snapshot()
                if panel.shown()[1] and self.headers.get('If-None-Match') == tag:
                    return self._send(304, ETag=tag)
                self._send(200, png, 'image/png', ETag=tag)
            elif path == '/screen/state':
                self._send(200, json.dumps({'frames': panel.shown()[1], 'backlight': panel.lit(),
                                            'running': alive()}).encode())
            else:
                self._send(404, b'not here', 'text/plain')

        def do_POST(self):
            if self.path.split('?')[0] != '/screen/touch':
                return self._send(404, b'not here', 'text/plain')
            try:
                t = json.loads(self.rfile.read(int(self.headers.get('Content-Length') or 0)))
                if t['type'] not in ('down', 'move', 'up'):
                    raise ValueError("type: down, move or up")
                panel.touch(t['type'], t.get('x', 0), t.get('y', 0))
                self._send(200, b'{}')
            except (OSError, ValueError, KeyError, TypeError) as e:
                self._send(400, json.dumps({'error': str(e)}).encode())

    signal.signal(signal.SIGTERM, lambda *a: (proc and proc.kill(), os._exit(0)))
    ThreadingHTTPServer.daemon_threads = True
    ThreadingHTTPServer(('0.0.0.0', port), Handler).serve_forever()


main()
