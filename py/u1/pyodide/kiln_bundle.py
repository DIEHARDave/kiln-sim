# Kiln simulator: what Snapmaker\x27s U1 klippy needs in the page, set up
# before klippy loads (py/kiln_lockstep.py imports this module when the
# bundle has it; py/u1/stage_u1.sh puts it in).
#
# queuefile: Snapmaker\x27s file writes go through a background thread, and
# a sync write waits for it. Pyodide has no threads ("can\x27t start new
# thread"), and the wait never ends. Here the operations run inline, as
# they are queued: a sync write\x27s future is done when put() returns.
#
# This file may be distributed under the terms of the GNU GPLv3 license.
import queue

import queuefile


class _InlineQueue(object):
    def __init__(self, listener):
        self._listener = listener

    def put(self, op, block=True, timeout=None):
        if op is not None:
            self._listener._process_operation(op)

    put_nowait = put

    def task_done(self):
        pass

    def join(self):
        pass

    def empty(self):
        return True

    def qsize(self):
        return 0


def _listener_init(self):
    self.bg_queue = _InlineQueue(self)
    self.bg_thread = None
    self.handler = queuefile.QueueHandler(self.bg_queue)


queuefile.QueueListener.__init__ = _listener_init
queuefile.QueueListener.stop = lambda self: None


# asyncfilereader: config and G-code reads go through a read thread once
# the reactor runs (and a print\x27s file is read ahead by it). Here a read
# request is served as it is queued, a close done at once, and a G-code
# file read ahead inline when its buffer is empty.
import asyncfilereader as _afr

_S = _afr._AsyncFileReaderSingleton
_S.start = lambda self: None
_S.stop = lambda self: None
_S._enqueue_read = lambda self, req: self._handle_read(req)
_S._enqueue_close = lambda self, cmd: self._handle_close(cmd)
_read = _afr.AsyncFileReader.read


def _read_ahead_first(self, n=8192):
    reader = _afr.get_async_file_reader()
    for _ in range(64):
        if self._buf or self.eof or self._closed or self._error is not None:
            break
        if not reader._maybe_readahead():
            break
    return _read(self, n)


_afr.AsyncFileReader.read = _read_ahead_first


# Threads: Pyodide has none. A worker that does one job (the flow
# calibrator's I/O) runs inline when it is started. The RFID reader's
# __bg_thread loops forever: kiln_shims runs it as a reactor greenlet
# (fm175xx_reader is in its PATCHED, the chips are py/u1/host/spidev.py),
# so it never gets here; a loop that does is not run (it would only spin).
import logging as _logging
import threading as _threading

_LOOPS = ('bg_thread',)


def _thread_start(self):
    target = getattr(self, '_target', None)
    name = getattr(target, '__name__', '') or ''
    self._kiln_done = True
    if any(n in name for n in _LOOPS):
        _logging.info("kiln: thread %s not run (no threads here)", name)
        return
    try:
        self.run()
    except Exception:
        _logging.exception("kiln: inline thread %s", name)


def _thread_join(self, timeout=None):
    if getattr(self, '_kiln_done', False):
        return
    return _orig_join(self, timeout)


def _thread_alive(self):
    if getattr(self, '_kiln_done', False):
        return False
    return _orig_alive(self)


_orig_join = _threading.Thread.join
_orig_alive = _threading.Thread.is_alive
_threading.Thread.start = _thread_start
_threading.Thread.join = _thread_join
_threading.Thread.is_alive = _thread_alive


# lava_io, the SoC's GPIO tool: klippy switches the MCUs' supplies with it
# (os.system("lava_io set MAIN_MCU_POWER=0"), at every start and on heater
# faults). Here "lava_io set NAME=VALUE ..." goes to the page's world
# (src/emu/u1world.js lavaIo); there are no other programs to run.
import os as _os


def _kiln_system(cmd):
    parts = str(cmd).split()
    if parts[:2] == ['lava_io', 'set']:
        try:
            import js
            for kv in parts[2:]:
                name, _, value = kv.partition('=')
                js.kilnU1LavaIo(name, value)
            return 0
        except Exception:
            _logging.exception("kiln: lava_io")
            return 1 << 8
    _logging.info("kiln: no programs here: %s", cmd)
    return 127 << 8


_os.system = _kiln_system
