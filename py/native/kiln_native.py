#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
# Kiln simulator, boards on the server: klippy under CPython in lockstep
# with native QEMU boards, as the page runs klippy (Pyodide) with its wasm
# boards.
#
# The same klippy bundle as the page's (public/klippy/u1.zip and the like,
# unpacked: klippy/, home/pyodide/, config/), the same lockstep glue
# (py/kiln_lockstep.py) and chelper changes (py/build_chelper.sh, built
# natively by build_chelper_native.sh). What the page provides in JS this
# file provides in Python:
#
#  - js.kilnHost: the clock (parkTime, advance), as src/emu/klippyhost.js:
#    the boards run to klippy's next wake in steps of QUANTUM, each parked
#    in turn; klippy's time is the earliest board's.
#  - the boards: each QEMU maps its lockstep page (KilnBridge,
#    qemu/hw/arm/kiln_common.h) from a file (KILN_BRIDGE=<dir>/<name>.kb),
#    which this host makes first, in lockstep. Their UART bytes go through
#    the page's rings; a board's port, opened by klippy, is a socket pair.
#  - the printer's Linux: klippy's own API socket (-a) and G-code pty (-I),
#    as native klippy has them, so a real Moonraker connects as to a
#    printer. Bytes on either end the boards' run early: klippy answers
#    within one step of printer time.
#  - js.kilnU1LavaIo: the U1's power rails, to the relay's lava_io socket
#    (server/u1/relay.py, which also carries the world between the boards).
#
# With --pace the printer runs no faster than wall time (times SPEED), as
# a real one; without it, as fast as the boards go.
#
# kiln_native.py --root DIR --bridge-dir DIR --board NAME=PORT [...]
#                --config FILE -a SOCKET -I PTY -l LOG [--pace [SPEED]]
#                [--lava-io SOCKET]
#
# This file may be distributed under the terms of the GNU GPLv3 license.
import argparse, ctypes, logging, mmap, os, select, socket, struct, sys
import time, types

# KilnBridge (qemu/hw/arm/kiln_common.h; src/emu/kilnboard.js)
TX_HEAD, TX_TAIL, RX_HEAD, RX_TAIL = 40, 44, 48, 52
EV_HEAD, EV_TAIL, FLAGS = 56, 60, 68
RUN_UNTIL, PARK_VIRT, RUN_SEQ, PARK_SEQ = 72, 80, 88, 92
TX, TX_SIZE = 96, 64 * 1024
RX, RX_SIZE = TX + TX_SIZE, 16 * 1024
EV, EV_COUNT, REC = RX + RX_SIZE, 65536, 16
IN_HEAD = EV + EV_COUNT * REC
SIZE = IN_HEAD + 8 + 4 * 8 + 1024 * REC
MAGIC = 0x4e4c494b
LOCKSTEP = 2
T0 = 1000.
QUANTUM = 0.002

_libc = ctypes.CDLL(None, use_errno=True)
_SYS_FUTEX = {'x86_64': 202, 'aarch64': 98}[os.uname().machine]


class _Timespec(ctypes.Structure):
    _fields_ = [('sec', ctypes.c_long), ('nsec', ctypes.c_long)]


def _futex_wait(addr, seen, seconds):
    ts = _Timespec(int(seconds), int((seconds % 1) * 1e9))
    _libc.syscall(_SYS_FUTEX, ctypes.c_void_p(addr), 0, ctypes.c_uint32(seen),
                  ctypes.byref(ts), None, 0)


def _futex_wake(addr):
    _libc.syscall(_SYS_FUTEX, ctypes.c_void_p(addr), 1, 0x7fffffff,
                  None, None, 0)


class Board:
    """One board's lockstep page, from the host's side (kilnboard.js)"""

    def __init__(self, path, name):
        self.name = name
        fd = os.open(path, os.O_RDWR | os.O_CREAT | os.O_TRUNC, 0o644)
        os.ftruncate(fd, SIZE)
        self.mm = mmap.mmap(fd, SIZE)
        os.close(fd)
        self.words = (ctypes.c_uint32 * (TX // 4)).from_buffer(self.mm)
        self.base = ctypes.addressof(self.words)
        self.words[FLAGS // 4] = LOCKSTEP
        self.seq = 0

    def ready(self):
        return self.words[0] == MAGIC

    def park_time(self):
        return struct.unpack_from('<q', self.mm, PARK_VIRT)[0]

    def resume(self, until_ns):
        struct.pack_into('<q', self.mm, RUN_UNTIL, int(until_ns))
        self.words[RUN_SEQ // 4] = (self.words[RUN_SEQ // 4] + 1) & 0xffffffff
        _futex_wake(self.base + RUN_SEQ)

    def parked(self):
        # until the board parks after self.seq
        w = self.words
        while w[PARK_SEQ // 4] == self.seq:
            _futex_wait(self.base + PARK_SEQ, self.seq, 0.1)
        self.seq = w[PARK_SEQ // 4]

    def tx_pending(self):
        return self.words[TX_HEAD // 4] != self.words[TX_TAIL // 4]

    def read_tx(self):
        w = self.words
        tail, head = w[TX_TAIL // 4], w[TX_HEAD // 4]
        n = (head - tail) & 0xffffffff
        a = tail % TX_SIZE
        if a + n <= TX_SIZE:
            out = self.mm[TX + a:TX + a + n]
        else:
            out = self.mm[TX + a:TX + TX_SIZE] + self.mm[TX:TX + a + n - TX_SIZE]
        w[TX_TAIL // 4] = head
        return out

    def write_rx(self, data):
        w = self.words
        head, tail = w[RX_HEAD // 4], w[RX_TAIL // 4]
        n = min(len(data), RX_SIZE - ((head - tail) & 0xffffffff))
        for i in range(n):
            self.mm[RX + (head + i) % RX_SIZE] = data[i]
        w[RX_HEAD // 4] = (head + n) & 0xffffffff
        return n

    def drop_events(self):
        # the event ring: the relay reads the boards' events on their
        # sockets; a full ring only counts what it loses, but keep it empty
        self.words[EV_TAIL // 4] = self.words[EV_HEAD // 4]


class Port:
    """A board's UART as klippy has it open: one end of a socket pair"""

    def __init__(self):
        self.sock = None
        self.out = b''   # the board's bytes klippy hasn't taken yet
        self.into = b''  # klippy's bytes the board's ring had no room for

    def open(self):
        self.close()
        mine, theirs = socket.socketpair()
        mine.setblocking(False)
        self.sock = mine
        fd = os.dup(theirs.fileno())
        theirs.close()
        os.set_blocking(fd, False)
        return fd

    def close(self):
        if self.sock is not None:
            self.sock.close()
        self.sock, self.out, self.into = None, b'', b''

    def to_board(self, board):
        if self.sock is None:
            return
        while True:
            if not self.into:
                try:
                    self.into = self.sock.recv(65536)
                except BlockingIOError:
                    return
                if not self.into:
                    return
            n = board.write_rx(self.into)
            self.into = self.into[n:]
            if self.into:
                return

    def from_board(self, data):
        if self.sock is None:
            return
        self.out += data
        try:
            n = self.sock.send(self.out)
            self.out = self.out[n:]
        except (BlockingIOError, BrokenPipeError):
            pass


class Host:
    """js.kilnHost: klippy's clock is the boards' (klippyhost.js)"""

    def __init__(self, boards, pace=None):
        self.boards = boards           # [(Board, Port)]
        self.pace = pace               # wall-time cap (speed), or None
        self.chargeHost = None
        self.watch = lambda: []        # fds that end a run early
        self.prof = os.environ.get('KILN_PROF') == '1'
        self._prof_reset()

    def _prof_reset(self):
        self.p_t0 = time.monotonic()
        self.p_emu0 = None
        self.p_runs = self.p_calls = 0
        self.p_klippy = self.p_boards = self.p_pace = 0.
        self.p_out = self.p_t0

    def _now(self):
        return min(b.park_time() for b, _ in self.boards) / 1e9

    def parkTime(self):
        return T0 + self._now()

    def status(self, json_text):
        pass

    def _wait_wall(self, emu):
        # hold the printer to wall time; G-code or an API request (an fd
        # ready) ends the wait: klippy takes it now
        if self.pace is None:
            return False
        if self.pace_virt0 is None:
            self.pace_virt0, self.pace_wall0 = emu, time.monotonic()
        lead = (emu - self.pace_virt0) / self.pace - (time.monotonic() - self.pace_wall0)
        if lead <= 0:
            if lead < -0.5:  # behind: don't run fast to catch up
                self.pace_virt0, self.pace_wall0 = emu, time.monotonic()
            return False
        fds = self.watch()
        if fds:
            r, _, _ = select.select(fds, [], [], lead)
            return bool(r)
        time.sleep(lead)
        return False

    pace_virt0 = None

    def advance(self, waketime):
        target = waketime - T0
        t = time.monotonic()
        if self.prof:
            self.p_klippy += t - self.p_out
            self.p_calls += 1
            if self.p_emu0 is None:
                self.p_emu0 = self._now()
        while True:
            now = self._now()
            step = min(target, now + QUANTUM) if len(self.boards) > 1 else target
            if self._wait_wall(step):
                break
            if self.prof:
                u = time.monotonic()
                self.p_pace += u - t
                t = u
            for b, p in self.boards:
                p.to_board(b)
                b.resume(step * 1e9)
            for b, _ in self.boards:
                b.parked()
            if self.prof:
                u = time.monotonic()
                self.p_boards += u - t
                t = u
                self.p_runs += 1
            sent = False
            for b, p in self.boards:
                b.drop_events()
                if b.tx_pending():
                    data = b.read_tx()
                    if p.sock is not None:
                        p.from_board(data)
                        sent = True
            if self._now() >= target - 1e-9 or sent:
                break
            fds = self.watch()
            if fds and select.select(fds, [], [], 0)[0]:
                break
        if self.prof:
            self.p_out = time.monotonic()
            if self.p_out - self.p_t0 > 10:
                wall = self.p_out - self.p_t0
                emu = self._now() - self.p_emu0
                logging.info("native prof: wall %.1f s emu %.2f s (%.2fx) advance %d"
                             " runs %d klippy %.0f%% pace %.0f%% boards %.0f%%",
                             wall, emu, emu / wall, self.p_calls, self.p_runs,
                             100 * self.p_klippy / wall, 100 * self.p_pace / wall,
                             100 * self.p_boards / wall)
                self._prof_reset()
        return T0 + self._now()


def _lava_io(path):
    def lava_io(name, value):
        s = socket.socket(socket.AF_UNIX)
        s.settimeout(5)
        s.connect(path)
        s.sendall(('set %s=%s\n' % (name, value)).encode())
        reply = s.recv(4096).decode().strip()
        s.close()
        if reply != 'ok':
            logging.warning("kiln: lava_io %s=%s: %s", name, value, reply)
    return lava_io


def _fetch_gcode(base):
    # Moonraker's copy of a G-code file into klippy's gcodes folder, as
    # the page does it (kiln_lockstep.py _files_from_moonraker)
    import urllib.parse, urllib.request
    def fetch(name, path):
        url = '%s/server/files/gcodes/%s' % (base.rstrip('/'),
                                             urllib.parse.quote(name))
        try:
            with urllib.request.urlopen(url, timeout=60) as r:
                data = r.read()
        except Exception as e:
            logging.info("kiln: %s not from Moonraker (%s)", name, e)
            return False
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, 'wb') as f:
            f.write(data)
        return True
    return fetch


def _js_modules(host, args):
    # the page's JS, as klippy's side (kiln_lockstep.py, kiln_shims.py,
    # the U1 bundle) reaches it
    js = types.ModuleType('js')
    js.kilnHost = host
    js.Object = types.SimpleNamespace(fromEntries=dict)
    if args.lava_io:
        js.kilnU1LavaIo = _lava_io(args.lava_io)
    sys.modules['js'] = js
    pyodide = types.ModuleType('pyodide')
    ffi = types.ModuleType('pyodide.ffi')
    ffi.run_sync = lambda x: x
    ffi.to_js = lambda x, **kw: x
    pyodide.ffi = ffi
    sys.modules['pyodide'] = pyodide
    sys.modules['pyodide.ffi'] = ffi


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--root', required=True, help="the unpacked klippy bundle")
    ap.add_argument('--bridge-dir', required=True)
    ap.add_argument('--board', action='append', required=True,
                    help="NAME=PORT: <bridge-dir>/NAME.kb, on klippy's PORT")
    ap.add_argument('--config', required=True)
    ap.add_argument('-a', dest='apiserver', required=True)
    ap.add_argument('-I', dest='input', required=True)
    ap.add_argument('-l', dest='logfile')
    ap.add_argument('--pace', nargs='?', type=float, const=1.0)
    ap.add_argument('--lava-io')
    ap.add_argument('--hostname')
    ap.add_argument('--moonraker', help="http://host:port: print files from"
                    " its gcodes folder (the page's fetchGcode)")
    args = ap.parse_args()

    handlers = [logging.FileHandler(args.logfile)] if args.logfile else None
    logging.basicConfig(level=logging.INFO, handlers=handlers,
                        format='%(message)s')

    boards, ports = [], {}
    for spec in args.board:
        name, _, port = spec.partition('=')
        b = Board(os.path.join(args.bridge_dir, name + '.kb'), name)
        p = Port()
        boards.append((b, p))
        ports[port] = p
    logging.info("kiln: waiting for %d boards", len(boards))
    deadline = time.monotonic() + 120
    while not all(b.ready() for b, _ in boards):
        if time.monotonic() > deadline:
            sys.exit("kiln: boards not up: %s"
                     % [b.name for b, _ in boards if not b.ready()])
        time.sleep(0.05)
    for b, _ in boards:
        b.parked()
    host = Host(boards, args.pace)
    if args.moonraker:
        host.fetchGcode = _fetch_gcode(args.moonraker)
    _js_modules(host, args)

    # klippy and the page's glue from the bundle
    root = os.path.abspath(args.root)
    # the host's own modules where the bundle has Pyodide's stand-ins
    # (greenlet over JSPI, pwd, grp)
    import greenlet, pwd, grp  # noqa: F401
    sys.path[:0] = [os.path.join(root, 'home', 'pyodide')]
    import urllib.request
    real_urlopen = urllib.request.urlopen
    kl_klippy = os.environ['KILN_KLIPPY'] = os.path.join(root, 'klippy')
    import kiln_lockstep as kl
    import kiln_shims
    kiln_shims.install()
    # a real Moonraker on this machine: urllib as it is
    urllib.request.urlopen = real_urlopen
    import klippy, reactor

    def port_open(self):
        p = ports.get(self.port)
        if p is None:
            raise kl.SerialException("no board on %s" % (self.port,))
        self.fd = p.open()
        self._kiln_port = p

    def port_close(self):
        if self.fd is not None:
            os.close(self.fd)
            self.fd = None
            self._kiln_port.close()
    kl.Serial.open = port_open
    kl.Serial.close = port_close

    serial_fds = set()

    def watch():
        # the reactor's fds but the boards' ports (their bytes come in
        # through the run itself)
        r = getattr(host, 'reactor', None)
        if r is None:
            return []
        return [fd for fd in r._fds if fd not in serial_fds]
    host.watch = watch
    orig_init = kl.LockstepReactor.__init__

    def reactor_init(self):
        orig_init(self)
        host.reactor = self
    kl.LockstepReactor.__init__ = reactor_init
    orig_start = kl._start_session

    def start_session(self, serial_dev, *a, **kw):
        serial_fds.add(serial_dev.fileno())
        return orig_start(self, serial_dev, *a, **kw)
    import serialhdl
    serialhdl.SerialReader._start_session = start_session

    if args.hostname:
        socket.gethostname = lambda: args.hostname
    # the G-code pty, as klippy -I makes it
    master, slave = os.openpty()
    os.set_blocking(master, False)
    try:
        os.unlink(args.input)
    except FileNotFoundError:
        pass
    os.symlink(os.ttyname(slave), args.input)
    import tty
    tty.setraw(slave)
    start_args = {'config_file': args.config, 'apiserver': args.apiserver,
                  'start_reason': 'startup', 'gcode_fd': master,
                  'software_version': 'kiln-sim-native',
                  'cpu_info': 'kiln-sim native boards', 'device': 'server',
                  'linux_version': os.uname().release}
    if args.logfile:
        start_args['log_file'] = args.logfile
    logging.info("kiln: %d boards in lockstep, klippy from %s, pace %s",
                 len(boards), kl_klippy, args.pace)
    while True:
        r = kl.LockstepReactor()
        kiln_shims.attach(r)
        printer = klippy.Printer(r, None, start_args)
        if hasattr(host, 'fetchGcode'):
            kl._files_from_moonraker(printer)
        res = printer.run()
        if res in ['exit', 'error_exit']:
            return res
        r.finalize()
        start_args['start_reason'] = res


if __name__ == '__main__':
    main()
