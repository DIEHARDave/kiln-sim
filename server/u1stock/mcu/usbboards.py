#!/usr/bin/env python3
"""Kiln simulator, U1 VM: the printer's five MCU boards as USB devices.

The VM sees them through QEMU's usb-redir (run.sh, U1S_BOARDS), so its own
kernel, sysfs, cdc_acm and dfu-util work on them; nothing in the guest is
replaced. A board runs its flash (DIR/main, e0..e3) or, when it gets power
with its boot line down, its chip's ROM loader: ST's DFU protocol ("DfuSe"),
as the AT32's is. A page is written when dfu-util sends it, so a power cut in
the middle leaves a flash that doesn't run.

The heads sit on ports 1-4 of a hub as in the printer, the main board on a
port of its own. The supplies and boot lines come from the guest
(POST /pins, a line of NAME=0|1), its GPIO chip being a stand-in too.

    usbboards.py DIR PORT [--main FILE] [--head FILE] [--unplugged e2,...]

DIR gets the flash files (from --main and --head if they aren't there), one
socket per board (usb-NAME.sock) and boards.log.
GET /state shows the boards; POST /power off|on is the printer's switch;
POST /slow MS makes every flash page take that long.
"""
import argparse
import http.server
import json
import os
import shutil
import socket
import struct
import threading
import time

from u1mcu import BOARDS, FLASH, PINS, boot_pin, product

HELLO, CONNECT, DISCONNECT, RESET, IFACES, EPS, SET_CONF, GET_CONF, CONF, \
    SET_ALT, GET_ALT, ALT = range(12)
START_INT, STOP_INT, INT_STATUS, CANCEL = 15, 16, 17, 21
CONTROL, BULK, INT = 100, 101, 103
OK, CANCELLED, STALL = 0, 1, 4
CAPS = 1 << 1 | 1 << 4 | 1 << 5 | 1 << 6   # device version, max packet size,
# 64-bit ids, 32-bit bulk lengths: QEMU's xHCI wants the last three

DFU_ID = (0x2e3c, 0xdf11)
IDLE, DNLOAD_SYNC, DNBUSY, DNLOAD_IDLE, MANIFEST_SYNC, MANIFEST, ERROR = 2, 3, 4, 5, 6, 7, 10
PAGE = 2048


def text(s):
    b = s.encode('utf-16le')
    return bytes([len(b) + 2, 3]) + b


class Board:
    def __init__(self, name, root, log):
        self.name, self.root, self.log = name, root, log
        self.path = os.path.join(root, name)
        self.lock = threading.RLock()
        self.sock = None            # QEMU's connection, once it said hello
        self.mode = 'off'
        self.slow = 0
        self.plugged = True
        self.reset_dfu()

    # --- the board

    def reset_dfu(self):
        self.state, self.status, self.addr, self.todo = IDLE, 0, 0x08000000, None

    def power(self, on, dfu=False):
        """a supply going off or coming on, the boot line read as the chip does"""
        with self.lock:
            mode = 'off' if not (on and self.plugged) else 'dfu' if dfu else 'run'
            if mode == 'run' and not self.product():
                mode = 'dead'       # its firmware doesn't start: not on USB
            if mode == self.mode:
                return
            self.unplug()
            self.mode = mode
            self.reset_dfu()
            self.log('%s: %s%s' % (self.name, mode, ' ' + self.product() if mode == 'run' else ''))
            self.plug()

    def product(self):
        return product(self.name, self.path)

    def flash(self, addr, data):
        """data None: erase the page at addr. False: not this chip's flash"""
        off = addr - 0x08000000
        n = PAGE if data is None else len(data)
        if off < 0 or off + n > FLASH[self.name]:
            return False
        if data is None:
            off -= off % PAGE
        with open(self.path, 'r+b') as f:
            size = f.seek(0, 2)
            if size < off:
                f.write(b'\xff' * (off - size))
            f.seek(off)
            f.write(b'\xff' * PAGE if data is None else data)
        return True

    # --- its descriptors

    def ids(self):
        if self.mode == 'dfu':
            return DFU_ID
        return (0x1d50, 0x606f if self.name == 'main' else 0x614e)

    def device(self):
        cls = 0 if self.mode == 'dfu' else 2
        return struct.pack('<BBHBBBBHHHBBBB', 18, 1, 0x200, cls, 0, 0, 64, *self.ids(), 0x100, 1, 2, 3, 1)

    def config(self):
        if self.mode == 'dfu':
            body = bytes([9, 4, 0, 0, 0, 0xfe, 1, 2, 4]) + struct.pack('<BBBHHH', 9, 0x21, 0x0b, 255, PAGE, 0x11a)
            n = 1
        else:                       # Klipper's usb_cdc.c
            body = bytes([9, 4, 0, 0, 1, 2, 2, 1, 0, 5, 0x24, 0, 0x10, 1, 4, 0x24, 2, 6, 5, 0x24, 6, 0, 1,
                          7, 5, 0x81, 3, 8, 0, 255,
                          9, 4, 1, 0, 2, 10, 0, 0, 0, 7, 5, 2, 2, 64, 0, 0, 7, 5, 0x83, 2, 64, 0, 0])
            n = 2
        return struct.pack('<BBHBBBBB', 9, 2, 9 + len(body), n, 1, 0, 0xc0, 50) + body

    def string(self, i):
        if i == 0:
            return b'\x04\x03\x09\x04'
        if self.mode == 'dfu':
            return text({1: 'Artery-Tech', 2: 'AT32 Bootloader DFU', 3: 'AT32',
                         4: '@Internal Flash  /0x08000000/%d*002Kg' % (FLASH[self.name] // PAGE)}.get(i, ''))
        return text({1: 'Klipper', 2: self.product() or '', 3: '12345'}.get(i, ''))

    # --- usbredir

    def send(self, kind, body=b'', ident=0):
        if self.sock:
            try:
                self.sock.sendall(struct.pack('<IIQ', kind, len(body), ident) + body)
            except OSError:
                self.sock = None

    def plug(self):
        if not self.sock or self.mode not in ('run', 'dfu'):
            return
        if self.mode == 'dfu':
            ifs, eps = [(0xfe, 1, 2)], {}
        else:
            ifs = [(2, 2, 1), (10, 0, 0)]
            eps = {0x81: (3, 255, 0, 8), 0x02: (2, 0, 1, 64), 0x83: (2, 0, 1, 64)}
        pad = [i for i in ifs] + [(0, 0, 0)] * (32 - len(ifs))
        self.send(IFACES, struct.pack('<I', len(ifs)) + bytes(list(range(len(ifs))) + [0] * (32 - len(ifs)))
                  + b''.join(bytes(p[k] for p in pad) for k in range(3)))
        rows = [(255, 0, 0, 0)] * 32
        rows[0] = rows[16] = (0, 0, 0, 64)
        for ep, row in eps.items():
            rows[(ep & 15) | (ep >> 3 & 16)] = row
        self.send(EPS, b''.join(bytes(r[k] for r in rows) for k in range(3))
                  + struct.pack('<32H', *(r[3] for r in rows)))
        cls = 0 if self.mode == 'dfu' else 2
        self.send(CONNECT, struct.pack('<BBBBHHH', 1, cls, 0, 0, *self.ids(), 0x100))

    def unplug(self):
        if self.mode in ('run', 'dfu'):
            self.send(DISCONNECT)

    def serve(self):
        path = os.path.join(self.root, 'usb-%s.sock' % self.name)
        if os.path.exists(path):
            os.unlink(path)
        srv = socket.socket(socket.AF_UNIX)
        srv.bind(path)
        srv.listen(1)
        while True:
            s, _ = srv.accept()
            try:
                self.session(s)
            except (OSError, EOFError):
                pass
            with self.lock:
                self.sock = None
            s.close()

    def session(self, s):
        def get(n):
            b = b''
            while len(b) < n:
                d = s.recv(n - len(b))
                if not d:
                    raise EOFError
                b += d
            return b
        s.sendall(struct.pack('<III', HELLO, 68, 0) + b'kiln-sim boards'.ljust(64, b'\0') + struct.pack('<I', CAPS))
        head = '<III'               # the hello's ids are 32 bits
        while True:
            kind, size, ident = struct.unpack(head, get(struct.calcsize(head)))
            body = get(size)
            with self.lock:
                if kind == HELLO:
                    head = '<IIQ'
                    self.sock = s
                    self.plug()
                else:
                    self.packet(kind, ident, body)

    def packet(self, kind, ident, body):
        if kind == SET_CONF:
            self.send(CONF, bytes([OK, body[0]]), ident)
        elif kind == GET_CONF:
            self.send(CONF, bytes([OK, 1]), ident)
        elif kind == SET_ALT:
            self.send(ALT, bytes([OK, body[0], body[1]]), ident)
        elif kind == GET_ALT:
            self.send(ALT, bytes([OK, body[0], 0]), ident)
        elif kind == START_INT:
            self.send(INT_STATUS, bytes([OK, body[0]]), ident)
        elif kind == BULK:
            ep, _, size, stream, high = struct.unpack_from('<BBHIH', body)
            if not ep & 0x80:       # taken and thrown away; nothing ever comes in
                self.send(BULK, struct.pack('<BBHIH', ep, OK, size, stream, high), ident)
            else:
                self.waiting = ep
        elif kind == CANCEL:
            self.send(BULK, struct.pack('<BBHIH', getattr(self, 'waiting', 0x83), CANCELLED, 0, 0, 0), ident)
        elif kind == CONTROL:
            ep, req, rt, _, value, index, size = struct.unpack_from('<BBBBHHH', body)
            after = None
            r = self.control(req, rt, value, body[10:], size)
            if isinstance(r, tuple):
                r, after = r
            if r is None:
                self.send(CONTROL, struct.pack('<BBBBHHH', ep, req, rt, STALL, value, index, 0), ident)
            else:
                r = r[:size]
                self.send(CONTROL, struct.pack('<BBBBHHH', ep, req, rt, OK, value, index,
                                               len(r) if ep & 0x80 else size) + r, ident)
            if after:
                after()

    def control(self, req, rt, value, data, size):
        """the answer; None stalls"""
        if rt == 0x80 and req == 6:
            kind, i = value >> 8, value & 255
            return {1: self.device, 2: self.config}[kind]() if kind in (1, 2) else \
                self.string(i) if kind == 3 else None
        if rt == 0x80 and req == 0:
            return b'\0\0'
        if self.mode == 'dfu' and rt & 0x7f == 0x21:
            return self.dfu(req, value, data, size)
        if self.mode == 'run' and rt == 0x21:       # line coding, DTR
            return b''
        if self.mode == 'run' and rt == 0xa1 and req == 0x21:
            return struct.pack('<IBBB', 250000, 0, 0, 8)
        return b'' if rt in (0, 1, 2) else None

    # --- the ROM loader

    def fail(self, status):
        self.state, self.status = ERROR, status

    def dfu(self, req, value, data, size):
        if req == 1:                                # DNLOAD
            if self.state not in (IDLE, DNLOAD_IDLE):
                self.fail(0x0f)
                return None
            self.todo = (value, bytes(data))
            self.state = DNLOAD_SYNC if size else MANIFEST_SYNC
            return b''
        if req == 3:                                # GETSTATUS
            wait, after = 0, None
            if self.state == DNLOAD_SYNC:
                self.state, wait = DNBUSY, max(1, self.slow)
                block, d = self.todo
                if block == 0 and d[:1] == b'\x21' and len(d) == 5:
                    self.addr, good = struct.unpack('<I', d[1:])[0], True
                elif block == 0 and d[:1] == b'\x41' and len(d) == 5:
                    good = self.flash(struct.unpack('<I', d[1:])[0], None)
                elif block == 0 and d == b'\x41':
                    open(self.path, 'wb').close()
                    good = True
                else:
                    good = block >= 2 and self.flash(self.addr + (block - 2) * PAGE, d)
                self.fine = good
            elif self.state == DNBUSY:
                self.state = DNLOAD_IDLE
                if not self.fine:
                    self.fail(0x08)                 # errADDRESS
            elif self.state == MANIFEST_SYNC:
                self.state, wait = MANIFEST, 50
                self.log('%s: leaves the loader, %s' % (self.name, self.product() or 'no firmware that runs'))
                after = lambda: threading.Timer(0.2, self.power, (True,)).start()
            return struct.pack('<BHBBB', self.status, wait, 0, self.state, 0)[:6], after
        if req == 4 or req == 6:                    # CLRSTATUS, ABORT
            self.state, self.status = IDLE, 0
            return b''
        if req == 5:                                # GETSTATE
            return bytes([self.state])
        if req == 2 and value == 0:                 # UPLOAD: the commands
            return b'\x00\x21\x41'
        return None


def main():
    p = argparse.ArgumentParser()
    p.add_argument('dir')
    p.add_argument('port', type=int)
    p.add_argument('--main')
    p.add_argument('--head')
    p.add_argument('--unplugged', default='')
    a = p.parse_args()
    os.makedirs(a.dir, exist_ok=True)
    lock = threading.Lock()

    def log(line):
        with lock, open(os.path.join(a.dir, 'boards.log'), 'a') as f:
            f.write('%.1f %s\n' % (time.time(), line))
    boards = {b: Board(b, a.dir, log) for b in BOARDS}
    pins = {n: 0 if n.endswith('POWER') else 1 for n in PINS}
    switch = {'on': True}
    for b, board in boards.items():
        src = a.main if b == 'main' else a.head
        if not os.path.exists(board.path) and src:
            shutil.copy(src, board.path)
        board.plugged = b not in a.unplugged.split(',')
        threading.Thread(target=board.serve, daemon=True).start()

    def apply():
        for b, board in boards.items():
            supply = 'MAIN_MCU_POWER' if b == 'main' else 'HEAD_MCU_POWER'
            on = bool(switch['on'] and pins[supply])
            # the boot line only counts at the moment the board gets power
            if on != (board.mode != 'off'):
                board.power(on, not pins[boot_pin(b)])

    class Controls(http.server.BaseHTTPRequestHandler):
        def answer(self, code, body=b''):
            self.send_response(code)
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            self.answer(200, json.dumps({
                'pins': pins, 'power': switch['on'],
                'boards': {b: [x.mode, x.product()] for b, x in boards.items()}}).encode() + b'\n')

        def do_POST(self):
            words = self.rfile.read(int(self.headers.get('Content-Length') or 0)).decode().split()
            try:
                if self.path == '/pins':
                    new = {k: int(v) for k, v in (w.split('=') for w in words)}
                    pins.update({k: v for k, v in new.items() if k in pins})
                elif self.path == '/power':
                    switch['on'] = words == ['on']
                    if not switch['on']:            # the SoC's pins go with it
                        pins.update({n: 0 if n.endswith('POWER') else 1 for n in PINS})
                elif self.path == '/slow':
                    for x in boards.values():
                        x.slow = int(words[0])
                else:
                    return self.answer(404)
            except (ValueError, IndexError):
                return self.answer(400)
            apply()
            self.answer(200, b'ok\n')

        def log_message(self, *_):
            pass

    http.server.ThreadingHTTPServer(('127.0.0.1', a.port), Controls).serve_forever()


if __name__ == '__main__':
    main()
