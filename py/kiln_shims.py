# SPDX-License-Identifier: GPL-3.0-or-later
# What a Klipper add-on asks of the host's Linux, in the simulator, for
# add-ons that run as they are (LaneTag for Klipper, AFC, ifs.py):
#
#  - threads run as reactor callbacks: Pyodide has no threads, and
#    klippy's reactor runs them like long G-code commands, each wait a
#    reactor.pause (so does taking a lock another one holds);
#  - the clock is klippy's (the emulated printer's), so timeouts pass in
#    printer time as everything else does;
#  - select() on a port and a queue's get() wait by pausing the reactor
#    too;
#  - termios and fcntl (a serial port's settings) do nothing: the ports
#    are the page's devices in Pyodide's FS (src/emu/pn532.js,
#    src/emu/lanetag_hub.js);
#  - urllib reaches the Moonraker the page runs on (server/), through the
#    page's server (/moonraker/), with the worker's fetch.
#
# The add-ons' modules (PATCHED: AFC, ifs.py, ..., the plugins' packages)
# get these in place of time, threading, queue, select, termios and fcntl
# whenever they import them, by "import" or "from ... import", at their top
# or in a function (install(), from py/kiln_lockstep.py). Klipper's and
# Kiln's other modules stay as they are.
#
# This file may be distributed under the terms of the GNU GPLv3 license.
import builtins, importlib.abc, importlib.util, io, logging, os, sys, types
import select as _select
import threading as _threading
import time as _time
import urllib.error, urllib.parse, urllib.request

import js
from greenlet import getcurrent
from pyodide.ffi import run_sync, to_js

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

# Every "thread" is a greenlet of the reactor's, and only a pause lets
# another one run: between pauses nothing else changes these.

LOCK_STEP = 0.005  # how often a waiting acquire() looks again (s)


class Lock(object):
    def __init__(self):
        self._held = False
    def _take(self):
        if self._held:
            return False
        self._held = True
        return True
    def acquire(self, blocking=True, timeout=-1):
        if not blocking and timeout != -1:
            raise ValueError("can't specify a timeout for a non-blocking call")
        if timeout < 0 and timeout != -1:
            raise ValueError('timeout value must be a non-negative number')
        if self._take():
            return True
        if not blocking:
            return False
        return _wait(self._take, None if timeout == -1 else timeout, LOCK_STEP)
    def release(self):
        if not self._held:
            raise RuntimeError('release unlocked lock')
        self._held = False
    def locked(self):
        return self._held
    def __enter__(self):
        return self.acquire()
    def __exit__(self, *exc):
        self.release()
    # what a Condition asks of its lock
    def _is_owned(self):
        return self._held
    def _release_save(self):
        self.release()
    def _acquire_restore(self, saved):
        self.acquire()


class RLock(Lock):
    """Its owner may take it again"""
    def __init__(self):
        self._owner, self._count = None, 0
    def _take(self):
        me = getcurrent()
        if self._owner is not None and self._owner is not me:
            return False
        self._owner = me
        self._count += 1
        return True
    def release(self):
        if not self._is_owned():
            raise RuntimeError('cannot release un-acquired lock')
        self._count -= 1
        if not self._count:
            self._owner = None
    def locked(self):
        return self._owner is not None
    def _is_owned(self):
        return self._owner is getcurrent()
    def _release_save(self):
        saved, self._count, self._owner = self._count, 0, None
        return saved
    def _acquire_restore(self, saved):
        self.acquire()
        self._count = saved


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
        self._lock = lock if lock is not None else RLock()
        self._waiters = []
        self.acquire, self.release = self._lock.acquire, self._lock.release
    def __enter__(self):
        return self._lock.__enter__()
    def __exit__(self, *exc):
        self.release()
    def _check(self):
        if not self._lock._is_owned():
            raise RuntimeError('cannot wait on or notify an un-acquired lock')
    def wait(self, timeout=None):
        self._check()
        me = [False]
        self._waiters.append(me)
        saved = self._lock._release_save()
        try:
            return _wait(lambda: me[0], timeout)
        finally:
            if me in self._waiters:
                self._waiters = [w for w in self._waiters if w is not me]
            self._lock._acquire_restore(saved)
    def wait_for(self, predicate, timeout=None):
        end = None if timeout is None else _now() + timeout
        result = predicate()
        while not result:
            left = None if end is None else end - _now()
            if left is not None and left <= 0:
                break
            self.wait(left)
            result = predicate()
        return result
    def notify(self, n=1):
        self._check()
        for w in self._waiters[:n]:
            w[0] = True
        del self._waiters[:n]
    def notify_all(self):
        self.notify(len(self._waiters))
    notifyAll = notify_all


class Semaphore(object):
    def __init__(self, value=1):
        if value < 0:
            raise ValueError('semaphore initial value must be >= 0')
        self._value = value
    def _take(self):
        if not self._value:
            return False
        self._value -= 1
        return True
    def acquire(self, blocking=True, timeout=None):
        if not blocking and timeout is not None:
            raise ValueError("can't specify timeout for non-blocking acquire")
        if self._take():
            return True
        return blocking and _wait(self._take, timeout, LOCK_STEP)
    def __enter__(self):
        return self.acquire()
    def release(self, n=1):
        self._value += n
    def __exit__(self, *exc):
        self.release()


class BoundedSemaphore(Semaphore):
    def __init__(self, value=1):
        Semaphore.__init__(self, value)
        self._initial = value
    def release(self, n=1):
        if self._value + n > self._initial:
            raise ValueError('Semaphore released too many times')
        self._value += n


_running = {}  # the threads that run: their greenlet -> Thread


class Thread(object):
    _count = 0
    def __init__(self, group=None, target=None, name=None, args=(), kwargs=None,
                 daemon=None):
        self._target, self._args, self._kwargs = target, args, kwargs or {}
        if name is None:
            Thread._count += 1
            name = 'Thread-%d' % Thread._count
        self.name = str(name)
        self.daemon = bool(daemon)
        self.ident = self.native_id = None
        self._started = self._done = False
    def start(self):
        if self._started:
            raise RuntimeError('threads can only be started once')
        self._started = True
        _reactor[0].register_callback(self._run)
    def _run(self, eventtime):
        me = getcurrent()
        self.ident = self.native_id = id(me)
        _running[me] = self
        try:
            self.run()
        except SystemExit:
            pass
        except Exception:
            logging.exception('kiln-sim: thread %s failed', self.name)
        finally:
            del _running[me]
            self._done = True
    def run(self):
        if self._target is not None:
            self._target(*self._args, **self._kwargs)
    def join(self, timeout=None):
        if not self._started:
            raise RuntimeError('cannot join thread before it is started')
        if _running.get(getcurrent()) is self:
            raise RuntimeError('cannot join current thread')
        _wait(lambda: self._done, None if timeout is None else max(0., timeout))
    def is_alive(self):
        return self._started and not self._done


class Timer(Thread):
    def __init__(self, interval, function, args=None, kwargs=None):
        Thread.__init__(self)
        self.interval, self.function = interval, function
        self.args, self.kwargs = args or [], kwargs or {}
        self.finished = Event()
    def cancel(self):
        self.finished.set()
    def run(self):
        if not self.finished.wait(self.interval):
            self.function(*self.args, **self.kwargs)
        self.finished.set()


def current_thread():
    """The Thread running; the reactor's own code: Python's main thread"""
    return _running.get(getcurrent()) or _threading.main_thread()


def get_ident():
    return current_thread().ident


threading_mod = _module(
    'threading', _threading, Lock=Lock, RLock=RLock, Event=Event,
    Condition=Condition, Semaphore=Semaphore, BoundedSemaphore=BoundedSemaphore,
    Thread=Thread, Timer=Timer, current_thread=current_thread,
    currentThread=current_thread, get_ident=get_ident)


# The add-ons' imports ---------------------------------------------------

SHIMS = {'time': time_mod, 'threading': threading_mod}


def _import(name, globals=None, locals=None, fromlist=(), level=0):
    if not level and name in SHIMS:
        return SHIMS[name]
    return builtins.__import__(name, globals, locals, fromlist, level)


# a module's builtins, with that import: Python takes them from the
# module's own globals, for all its code
_BUILTINS = dict(builtins.__dict__, __import__=_import)


# queue: Python's own, on these locks -------------------------------------

def _queue_module():
    m = types.ModuleType('queue')
    m.__builtins__ = _BUILTINS
    exec(importlib.util.find_spec('queue').loader.get_code('queue'), m.__dict__)
    # (the one in C waits on a lock of its own)
    m.SimpleQueue = m._PySimpleQueue
    return m


queue_mod = _queue_module()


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
    # a body without a type is a form, as urllib's HTTP handler sends it
    if body is not None and not any(k.lower() == 'content-type' for k in headers):
        headers['Content-Type'] = 'application/x-www-form-urlencoded'
    began = _time.perf_counter()
    try:
        r = run_sync(js.kilnHost.httpFetch(
            target, req.get_method(), to_js(headers, dict_converter=js.Object.fromEntries),
            to_js(bytes(body)) if body is not None else None,
            int((timeout or 10.) * 1000)))
    except Exception as exc:
        raise urllib.error.URLError(str(exc))
    finally:
        # (a thread's wait on the printer, not klippy's work)
        charge = getattr(_reactor[0], '_charge', None)
        if charge is not None:
            charge.waited(_time.perf_counter() - began)
    out = bytes(r.body.to_py())
    if r.status >= 400:
        raise urllib.error.HTTPError(url, r.status, 'HTTP %d' % r.status, {}, io.BytesIO(out))
    return _Response(url, r.status, out)


# Putting them in ---------------------------------------------------------

SHIMS.update(select=select_mod, termios=termios_mod, fcntl=fcntl_mod, queue=queue_mod)


def attach(reactor):
    """klippy's reactor (a new one at each RESTART): the clock and threads'"""
    _reactor[0] = reactor
    _running.clear()


# klippy's extras that get the shims as they load: AFC (AFC*.py), the IFS
# module (ifs.py), the hub's own (hub_lanes.py, lanetag_hub.py), Kiln
# OS's speaker (ad5x_sound.py: its player thread, below) and the U1's RFID
# reader (fm175xx_reader.py: its __bg_thread polls the chips, py/u1/host/
# spidev.py, as a reactor greenlet); and Klipper's input shaper
# calculation (shaper_calibrate.py: its work in a child process, below);
# and the plugins' packages (py/kiln_lanetag.py, py/kiln_ffvds.py)
PATCHED = ('lanetag', 'ffvds', 'extras.AFC', 'extras.ifs', 'extras.hub_lanes', 'extras.lanetag_hub',
           'extras.ad5x_sound', 'extras.fm175xx_reader', 'extras.shaper_calibrate')


class NoSpeaker(object):
    """ad5x_sound's PlayerWorker without its thread: the simulator has no
    speaker and runs no programs (the player), so a request only goes to
    the log. A thread that waits for work forever can't run as a reactor
    callback (SOUND_STOP shut klippy down: "can't start new thread")"""
    def __init__(self, reactor):
        self.proc = None
    def submit(self, request):
        if isinstance(request, (list, tuple)):
            logging.info('kiln-sim: no speaker: %s', ' '.join(map(str, request)))
    def playing(self):
        return False
    def idle(self, timeout):
        return True
    def close(self, timeout=None):
        pass


def _inline_calculation(self, method, args):
    """shaper_calibrate's background_process_exec without the child
    process (Pyodide has none: multiprocessing.Pipe fails, "Not
    supported"): the calculation runs in klippy itself and the printer
    waits for it, as the result is waited for anyway"""
    try:
        return method(*args)
    except Exception:
        logging.exception('Exception in remote calculation')
        raise self.error('Error in remote calculation')


def _special(module):
    if module.__name__ == 'extras.ad5x_sound' and hasattr(module, 'PlayerWorker'):
        module.PlayerWorker = NoSpeaker
    if module.__name__ == 'extras.shaper_calibrate' and hasattr(module, 'ShaperCalibrate'):
        module.ShaperCalibrate.background_process_exec = _inline_calculation


def _wanted(name):
    return any(name == p or name.startswith(p + '_') or name.startswith(p + '.')
               or (p == 'extras.AFC' and name.startswith(p)) for p in PATCHED)


class _Loader(importlib.abc.Loader):
    def __init__(self, loader):
        self._loader = loader
    def __getattr__(self, name):
        return getattr(self._loader, name)
    def create_module(self, spec):
        return self._loader.create_module(spec)
    def exec_module(self, module):
        module.__builtins__ = _BUILTINS
        self._loader.exec_module(module)
        _special(module)
        if module.__name__ in PATCHED:
            logging.info('kiln-sim: %s runs with the simulator\'s threads and clock',
                         module.__name__)


class _Finder(importlib.abc.MetaPathFinder):
    def find_spec(self, name, path, target=None):
        if not _wanted(name):
            return None
        for finder in sys.meta_path:
            if finder is self or not hasattr(finder, 'find_spec'):
                continue
            spec = finder.find_spec(name, path, target)
            if spec is not None:
                if hasattr(spec.loader, 'exec_module'):
                    spec.loader = _Loader(spec.loader)
                return spec
        return None


def install():
    """Once, before klippy loads its extras"""
    if any(isinstance(f, _Finder) for f in sys.meta_path):
        return
    # termios/fcntl may be missing in Pyodide: imports find these
    for name in ('termios', 'fcntl'):
        sys.modules.setdefault(name, SHIMS[name])
    urllib.request.urlopen = urlopen
    sys.meta_path.insert(0, _Finder())
