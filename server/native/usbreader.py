#!/usr/bin/env python3
# A card reader on an emulated printer's USB (m1drun.sh): a PN532 on a CH340
# adapter (/dev/ttyUSB0) or a LaneTag Bridge (/dev/ttyACM0), with a tag on
# it. The chip is the page's model (src/emu/pn532.js, in usbreader.mjs); the
# port is a pseudoterminal, with the sysfs entries a USB serial port has. It
# is hardware only: what reads it runs on the printer.
#
# usage: usbreader.py DEV_DIR SYS_DIR PORT [STATE_FILE]
#        DEV_DIR, SYS_DIR: the printer's /dev and /sys/class/tty
# GET /reader: what is plugged in, the tag. POST /reader, any of:
#   {"reader": "none" | "pn532" | "bridge"}
#   {"tag": {"text": "SPOOL:12"} | {"openspool": {"type": "PLA", ...}} |
#           {"mime": ..., "payload": ...} | {"memory": hex} | {} (blank) | null}
#           ("uid": 14 hex digits in it, else one made from the content)
#   {"weight": grams on the bridge's scale}
#
# This file may be distributed under the terms of the GNU GPLv3 license.
import errno, json, os, pty, select, shutil, subprocess, sys, threading, time, tty
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
# what each says it is on USB: tty, vendor, product, names, the by-id link
USB = {
    'pn532': ('ttyUSB0', '1a86', '7523', '', 'USB Serial', 'usb-1a86_USB_Serial-if00-port0'),
    'bridge': ('ttyACM0', '303a', '1001', 'LaneTag', 'LaneTag Bridge',
               'usb-LaneTag_LaneTag_Bridge-if00'),
}
USB_PORT = '2-1.4'


class Reader:
    def __init__(self, dev, sys_tty, keep):
        self.dev, self.sys, self.keep = dev, sys_tty, keep
        self.lock = threading.RLock()
        self.state = {'reader': 'none', 'tag': None, 'weight': 0}
        self.uid = None
        self.error = None
        self.written = None
        self.master = None
        self.answer = threading.Event()
        self.model = subprocess.Popen(['node', os.path.join(HERE, 'usbreader.mjs')],
                                      stdin=subprocess.PIPE, stdout=subprocess.PIPE)
        threading.Thread(target=self._from_model, daemon=True).start()
        self._unplug()
        kept = {}
        try:
            with open(keep) as f:
                kept = json.load(f)
        except (OSError, ValueError, TypeError):
            pass
        self.set({k: v for k, v in kept.items() if k in self.state})
        threading.Thread(target=self._from_port, daemon=True).start()

    def _send(self, msg):
        self.model.stdin.write(json.dumps(msg).encode() + b'\n')
        self.model.stdin.flush()

    def _from_model(self):
        for line in self.model.stdout:
            m = json.loads(line)
            if 'tx' in m:
                with self.lock:
                    if self.master is not None:
                        try:
                            os.write(self.master, bytes.fromhex(m['tx']))
                        except OSError:
                            pass
            elif 'written' in m:
                # the tag as the host wrote it stays on the reader
                self.written = m['written']
                self.state['tag'] = dict(m['written'])
                self._save()
            else:
                self.uid, self.error = m.get('tag', self.uid), m.get('error')
                self.answer.set()
        os._exit(1)

    # the port -------------------------------------------------------------
    def _open(self):
        self.master, slave = pty.openpty()
        tty.setraw(slave)
        name = os.ttyname(slave)
        os.close(slave)         # (held open, the host's TIOCEXCL would stay)
        self.opened = False
        node = os.path.join(self.dev, USB[self.state['reader']][0])
        os.symlink(name, node + '.new')
        os.replace(node + '.new', node)

    def _unplug(self):
        if self.master is not None:
            os.close(self.master)
            self.master = None
        for name, *_, link in USB.values():
            for p in (os.path.join(self.dev, name), os.path.join(self.sys, name),
                      os.path.join(self.dev, 'serial/by-id', link)):
                if os.path.islink(p):
                    os.unlink(p)
        shutil.rmtree(os.path.join(self.dev, 'serial'), ignore_errors=True)
        shutil.rmtree(os.path.join(self.sys, '.usb'), ignore_errors=True)

    def _plug(self):
        name, vid, pid, maker, product, link = USB[self.state['reader']]
        usb = os.path.join(self.sys, '.usb', USB_PORT)
        node = os.path.join(usb, USB_PORT + ':1.0', name)
        os.makedirs(node)
        for k, v in (('idVendor', vid), ('idProduct', pid), ('manufacturer', maker), ('product', product)):
            if v:
                with open(os.path.join(usb, k), 'w') as f:
                    f.write(v + '\n')
        os.symlink('..', os.path.join(node, 'device'))
        os.symlink(os.path.relpath(node, self.sys), os.path.join(self.sys, name))
        self._open()
        os.makedirs(os.path.join(self.dev, 'serial/by-id'))
        os.symlink('../../' + name, os.path.join(self.dev, 'serial/by-id', link))

    def _from_port(self):
        while True:
            fd = self.master
            if fd is None:
                time.sleep(0.1)
                continue
            try:
                if not select.select([fd], [], [], 0.2)[0]:
                    self.opened = True      # (no hangup: someone has it open)
                    continue
                data = os.read(fd, 4096)
            except (OSError, ValueError) as e:
                with self.lock:
                    if fd == self.master and getattr(e, 'errno', 0) == errno.EIO and self.opened:
                        # closed: a new terminal, without what the last
                        # one to open it set
                        os.close(fd)
                        self._open()
                time.sleep(0.02)
                continue
            self.opened = True
            with self.lock:
                self._send({'rx': data.hex()})

    # controls ---------------------------------------------------------------
    def _save(self):
        if self.keep:
            with open(self.keep + '.tmp', 'w') as f:
                json.dump(self.state, f)
            os.replace(self.keep + '.tmp', self.keep)

    def set(self, msg):
        if not isinstance(msg, dict) or set(msg) - set(self.state):
            raise ValueError('reader, tag or weight')
        kind = msg.get('reader', self.state['reader'])
        if kind != 'none' and kind not in USB:
            raise ValueError('reader: none, pn532 or bridge')
        with self.lock:
            if 'tag' in msg:
                self.answer.clear()
                self._send({'tag': msg['tag']})
        if 'tag' in msg:
            self.answer.wait(5)
            if self.error:
                raise ValueError(self.error)
            self.state['tag'] = msg['tag']
        with self.lock:
            if 'reader' in msg and (kind != self.state['reader'] or self.master is None):
                self._unplug()
                self.state['reader'] = kind
                self._send({'reader': kind})
                if kind != 'none':
                    self._plug()
                    self._send({'weight': self.state['weight']})
            if 'weight' in msg:
                self.state['weight'] = float(msg['weight'])
                self._send({'weight': self.state['weight']})
        self._save()

    def status(self):
        port = None if self.master is None else '/dev/' + USB[self.state['reader']][0]
        return dict(self.state, port=port, uid=self.uid if self.state['tag'] is not None else None,
                    written=self.written)


def main():
    dev, sys_tty, port = sys.argv[1], sys.argv[2], int(sys.argv[3])
    reader = Reader(dev, sys_tty, sys.argv[4] if len(sys.argv) > 4 else None)

    class Handler(BaseHTTPRequestHandler):
        def _reply(self, code, obj):
            body = json.dumps(obj).encode()
            self.send_response(code)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            self._reply(200, reader.status())

        def do_POST(self):
            try:
                n = int(self.headers.get('Content-Length') or 0)
                reader.set(json.loads(self.rfile.read(n) or b'{}'))
            except (ValueError, TypeError, KeyError) as e:
                return self._reply(400, {'error': str(e)})
            self._reply(200, reader.status())

        def log_message(self, fmt, *args):
            pass
    ThreadingHTTPServer(('127.0.0.1', port), Handler).serve_forever()


main()
