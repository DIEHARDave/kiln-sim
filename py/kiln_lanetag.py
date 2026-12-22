# SPDX-License-Identifier: GPL-3.0-or-later
# LaneTag for Klipper (lanetag-klipper, the plugin Kiln OS lists as
# lanetag_klipper) in the simulator: the plugin as it is, from its
# folder where Kiln OS installs it (/data/ad5x/plugins/lanetag_klipper),
# with what it asks of the host's Linux here instead:
#
#  - its threads (the reader loop, Spoolman, the network scan) run as
#    reactor callbacks: Pyodide has no threads, and klippy's reactor
#    runs them like long G-code commands, each wait a reactor.pause;
#  - its clock is klippy's (the emulated printer's), so the reader's
#    timeouts pass in printer time as everything else does;
#  - select() on the reader's port waits by pausing the reactor too;
#  - termios and fcntl (the serial port's settings) do nothing: the
#    reader is the page's PN532 (src/emu/pn532.js), a device in
#    Pyodide's FS;
#  - urllib reaches the Moonraker the page runs on (server/), through
#    the page's server (/moonraker/), with the worker's fetch.
#
# extras/lanetag_klipper.py (this simulator's, staged by py/stage.sh)
# calls load_config() here in place of the plugin's own entry point.
#
# This file may be distributed under the terms of the GNU GPLv3 license.
import importlib, io, logging, os, pkgutil, sys, types
import select as _select
import threading as _threading
import time as _time
import urllib.error, urllib.parse, urllib.request

import js
from pyodide.ffi import run_sync, to_js

PLUGIN = '/data/ad5x/plugins/lanetag_klipper'
_reactor = [None]


def _now():
    r = _reactor[0]
    return r.monotonic() if r is not None else _time.monotonic()


def _pause_until(t):
    r = _reactor[0]
    if r is None:
        return
    r.pause(max(t, r.monotonic() + 0.000001))


def _sleep(seconds):
    if seconds > 0:
        _pause_until(_now() + seconds)


def _wait(done, timeout, step=0.05):
    """Pause the reactor until done() or timeout (None: no limit)."""
    deadline = None if timeout is None else _now() + timeout
    while not done():
        now = _now()
        if deadline is not None and now >= deadline:
            return False
        _pause_until(now + step if deadline is None else min(now + step, deadline))
    return True


def _module(name, real, **over):
    m = types.ModuleType(name)
    m.__dict__.update(real.__dict__)
    m.__dict__.update(over)
    return m


# time -----------------------------------------------------------------

time_mod = _module('time', _time, monotonic=_now, sleep=_sleep)


# threading ------------------------------------------------------------

class Lock(object):
    def __init__(self):
        self._held = False
    def acquire(self, blocking=True, timeout=-1):
        self._held = True
        return True
    def release(self):
        self._held = False
    def locked(self):
        return self._held
    __enter__ = acquire
    def __exit__(self, *exc):
        self.release()


class Event(object):
    def __init__(self):
        self._flag = False
    def is_set(self):
        return self._flag
    isSet = is_set
    def set(self):
        self._flag = True
    def clear(self):
        self._flag = False
    def wait(self, timeout=None):
        return _wait(lambda: self._flag, timeout)


class Condition(object):
    def __init__(self, lock=None):
        self._lock = lock or Lock()
        self._gen = 0
    def acquire(self, *a, **k):
        return self._lock.acquire()
    def release(self):
        self._lock.release()
    __enter__ = acquire
    def __exit__(self, *exc):
        self.release()
    def wait(self, timeout=None):
        gen = self._gen
        return _wait(lambda: self._gen != gen, timeout)
    def wait_for(self, predicate, timeout=None):
        return _wait(predicate, timeout)
    def notify(self, n=1):
        self._gen += 1
    def notify_all(self):
        self._gen += 1
    notifyAll = notify_all


class Thread(object):
    def __init__(self, group=None, target=None, name=None, args=(), kwargs=None,
                 daemon=None):
        self._target, self._args, self._kwargs = target, args, kwargs or {}
        self.name = name or 'Thread'
        self.daemon = bool(daemon)
        self._started = self._done = False
    def start(self):
        self._started = True
        _reactor[0].register_callback(self._run)
    def _run(self, eventtime):
        try:
            self.run()
        except Exception:
            logging.exception('lanetag_klipper (sim): %s failed', self.name)
        finally:
            self._done = True
    def run(self):
        if self._target is not None:
            self._target(*self._args, **self._kwargs)
    def join(self, timeout=None):
        if self._started:
            _wait(lambda: self._done, timeout)
    def is_alive(self):
        return self._started and not self._done


threading_mod = _module('threading', _threading, Lock=Lock, RLock=Lock,
                        Event=Event, Condition=Condition, Thread=Thread)


# select ---------------------------------------------------------------

def _fd(x):
    return x if isinstance(x, int) else x.fileno()


def _ready(rlist, wlist):
    # poll(), as klippy's reactor uses: Pyodide's select() doesn't ask a
    # device in its FS (the reader) whether it is ready, poll() does
    p = _select.poll()
    masks = {}
    for x in rlist:
        masks[_fd(x)] = masks.get(_fd(x), 0) | _select.POLLIN
    for x in wlist:
        masks[_fd(x)] = masks.get(_fd(x), 0) | _select.POLLOUT
    for fd, mask in masks.items():
        p.register(fd, mask)
    got = dict(p.poll(0))
    err = _select.POLLERR | _select.POLLHUP
    return ([x for x in rlist if got.get(_fd(x), 0) & (_select.POLLIN | err)],
            [x for x in wlist if got.get(_fd(x), 0) & (_select.POLLOUT | err)], [])


def _select_fn(rlist, wlist, xlist, timeout=None):
    deadline = None if timeout is None else _now() + timeout
    while True:
        res = _ready(rlist, wlist)
        if any(res):
            return res
        now = _now()
        if deadline is not None and now >= deadline:
            return res
        _pause_until(now + 0.002 if deadline is None else min(now + 0.002, deadline))


select_mod = _module('select', _select, select=_select_fn)


# termios and fcntl: a serial port's settings, nothing to set here ---------

def _drain(fd):
    while True:
        try:
            if not os.read(fd, 4096):
                return
        except OSError:
            return


class _TermiosError(Exception):
    pass


termios_mod = types.ModuleType('termios')
for _i, _n in enumerate(('TCSANOW', 'TCIFLUSH', 'TCOFLUSH', 'TCIOFLUSH', 'VMIN',
                         'VTIME', 'CS8', 'CREAD', 'CLOCAL', 'TIOCEXCL',
                         'TIOCM_DTR', 'TIOCM_RTS', 'TIOCMBIC', 'TIOCMBIS')):
    setattr(termios_mod, _n, 1 << _i if _n.startswith(('CS', 'CR', 'CL', 'TIOCM_'))
            else _i)
for _b in (9600, 19200, 38400, 57600, 115200, 230400, 460800, 921600):
    setattr(termios_mod, 'B%d' % _b, _b)
termios_mod.error = _TermiosError
termios_mod.tcgetattr = lambda fd: [0, 0, 0, 0, 115200, 115200, [0] * 32]
termios_mod.tcsetattr = lambda fd, when, attrs: None
termios_mod.tcflush = lambda fd, queue: _drain(fd) if queue != termios_mod.TCOFLUSH else None
termios_mod.tcdrain = lambda fd: None

fcntl_mod = types.ModuleType('fcntl')
fcntl_mod.ioctl = lambda fd, request, arg=0, mutate=True: arg
fcntl_mod.fcntl = lambda fd, cmd, arg=0: 0
fcntl_mod.flock = lambda fd, op: None
fcntl_mod.LOCK_EX, fcntl_mod.LOCK_NB, fcntl_mod.LOCK_UN = 2, 4, 8


# urllib: this printer's Moonraker, through the page's server ---------------

class _Response(io.BytesIO):
    def __init__(self, url, status, data):
        io.BytesIO.__init__(self, data)
        self.url, self.status, self.code = url, status, status
        self.headers = {}
    def getcode(self):
        return self.status
    def geturl(self):
        return self.url


def urlopen(req, data=None, timeout=10., **kw):
    if not isinstance(req, urllib.request.Request):
        req = urllib.request.Request(req, data=data)
    url = req.full_url
    moonraker = getattr(js.kilnHost, 'moonraker', None)
    parts = urllib.parse.urlsplit(url)
    if parts.hostname not in ('127.0.0.1', 'localhost') or parts.port not in (7125, None):
        raise urllib.error.URLError('the simulator reaches only its own Moonraker (%s)'
                                    % (parts.hostname,))
    if not moonraker:
        raise urllib.error.URLError('no Moonraker: this page runs without server/')
    target = moonraker + parts.path.lstrip('/') + ('?' + parts.query if parts.query else '')
    body = req.data
    if isinstance(body, str):
        body = body.encode()
    headers = dict(req.header_items())
    try:
        r = run_sync(js.kilnHost.httpFetch(
            target, req.get_method(), to_js(headers, dict_converter=js.Object.fromEntries),
            to_js(bytes(body)) if body is not None else None,
            int((timeout or 10.) * 1000)))
    except Exception as exc:
        raise urllib.error.URLError(str(exc))
    out = bytes(r.body.to_py())
    if r.status >= 400:
        raise urllib.error.HTTPError(url, r.status, 'HTTP %d' % r.status, {}, io.BytesIO(out))
    return _Response(url, r.status, out)


urllib.request.urlopen = urlopen


# The plugin ------------------------------------------------------------

SHIMS = {'time': time_mod, 'threading': threading_mod, 'select': select_mod,
         'termios': termios_mod, 'fcntl': fcntl_mod}


def _patch(module):
    for attr, shim in SHIMS.items():
        if attr in module.__dict__ and isinstance(module.__dict__[attr], types.ModuleType):
            module.__dict__[attr] = shim


def load_config(config):
    _reactor[0] = config.get_printer().get_reactor()
    path = os.path.join(PLUGIN, 'python')
    if path not in sys.path:
        sys.path.insert(0, path)
    # termios/fcntl may be missing in Pyodide: the plugin's imports find these
    for name in ('termios', 'fcntl'):
        sys.modules.setdefault(name, SHIMS[name])
    # Klipper keeps modules over a RESTART: the package anew each time (as
    # the plugin's own entry point does), patched before it runs
    for name in list(sys.modules):
        if name == 'lanetag' or name.startswith('lanetag.'):
            del sys.modules[name]
    import lanetag
    for info in pkgutil.walk_packages(lanetag.__path__, 'lanetag.'):
        try:
            importlib.import_module(info.name)
        except Exception as exc:
            logging.info('lanetag_klipper (sim): %s not loaded: %s', info.name, exc)
    for name, module in list(sys.modules.items()):
        if module is not None and (name == 'lanetag' or name.startswith('lanetag.')):
            _patch(module)
    from lanetag import klipper_plugin
    return klipper_plugin.load_config(config, 'kiln')
