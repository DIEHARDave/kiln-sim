# kiln_threads.py: Kiln's resume writer and sound player without threads
#   python3 -m unittest discover py
# The modules are Kiln's as far as their threads go (v1.3.0, v1.3.1).
#
# This file may be distributed under the terms of the GNU GPLv3 license.
import json
import os
import sys
import tempfile
import threading
import types
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import kiln_threads  # noqa: E402

HEAD = '''import json, logging, os, threading


class StateWriter:
    def __init__(self, path):
        self.path = path
        self.lock = threading.Lock()
        self.cond = threading.Condition(self.lock)
        self.files = threading.Lock()
        self.waiting = None
        self.removing = None
        self.busy = False
        self.epoch = 0
        self.stopping = False
        self.thread = None

'''
OLD = HEAD + '''    def submit(self, st):
        with self.lock:
            if self.stopping:
                return
            self.waiting = (self.epoch, st)
            if self.thread is None:
                self.thread = threading.Thread(
                    target=self._run, name="ad5x_resume-writer")
                self.thread.daemon = True
                self.thread.start()
            self.cond.notify_all()

    def clear(self):
        with self.lock:
            self.epoch += 1
            self.waiting = None

    def _run(self):
        while True:
            with self.lock:
                while self.waiting is None and not self.stopping:
                    self.cond.wait()
                if self.waiting is None:
                    return
                epoch, st = self.waiting
                self.waiting = None
                self.busy = True
            try:
                self._write_one(epoch, st)
            finally:
                with self.lock:
                    self.busy = False
                    self.cond.notify_all()

    def _write_one(self, epoch, st):
        with open(self.path, "w") as f:
            json.dump(st, f)
'''
NEW = HEAD + '''    def submit(self, st):
        with self.lock:
            if self.stopping:
                return
            self.waiting = (self.epoch, st)
            self._wake()

    def remove(self):
        with self.lock:
            if self.stopping:
                return
            self.epoch += 1
            self.waiting = None
            self.removing = self.epoch
            self._wake()

    def _wake(self):
        # The lock is held
        if self.thread is None:
            self.thread = threading.Thread(
                target=self._run, name="ad5x_resume-writer")
            self.thread.daemon = True
            self.thread.start()
        self.cond.notify_all()

    def _run(self):
        while True:
            with self.lock:
                while (self.waiting is None and self.removing is None
                       and not self.stopping):
                    self.cond.wait()
                removing = self.removing
                if removing is None:
                    if self.waiting is None:
                        return
                    epoch, st = self.waiting
                    self.waiting = None
                self.busy = True
            try:
                if removing is not None:
                    os.unlink(self.path)
                else:
                    with open(self.path, "w") as f:
                        json.dump(st, f)
            finally:
                with self.lock:
                    self.busy = False
                    if removing is not None and self.removing == removing:
                        self.removing = None
                    self.cond.notify_all()
'''
SOUND = '''import threading


class PlayerWorker:
    def __init__(self):
        self.lock = threading.Lock()
        self.cond = threading.Condition(self.lock)
        self.waiting = None
        self.thread = None

    def submit(self, request):
        with self.lock:
            self.waiting = request
            if self.thread is None:
                self.thread = threading.Thread(target=self._run,
                                               name="ad5x_sound")
                self.thread.daemon = True
                self.thread.start()
            self.cond.notify_all()
'''


def load(name, text):
    m = types.ModuleType(name)
    exec(compile(kiln_threads.without(name, text), name, 'exec'), m.__dict__)
    return m


class Threads(unittest.TestCase):
    def setUp(self):
        d = tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        self.path = os.path.join(d.name, 'state.json')
        # as in Pyodide
        p = mock.patch.object(threading.Thread, 'start', side_effect=RuntimeError("can't start new thread"))
        p.start()
        self.addCleanup(p.stop)

    def state(self):
        with open(self.path) as f:
            return json.load(f)

    def test_both_write_at_once(self):
        for text in (OLD, NEW):
            w = load('ad5x_resume.py', text).StateWriter(self.path)
            for n in (1, 2):
                w.submit({'n': n})
                self.assertEqual(self.state(), {'n': n})
            self.assertEqual((w.waiting, w.busy, w.stopping, w.thread), (None, False, False, None))
            w.stopping = True   # klippy's exit
            w.submit({'n': 3})
            self.assertEqual(self.state(), {'n': 2})

    def test_the_new_one_removes_at_once(self):
        w = load('ad5x_resume.py', NEW).StateWriter(self.path)
        w.submit({'n': 1})
        w.remove()
        self.assertFalse(os.path.exists(self.path))
        self.assertIsNone(w.removing)
        w.submit({'n': 2})
        self.assertEqual(self.state(), {'n': 2})

    def test_no_player(self):
        w = load('ad5x_sound.py', SOUND).PlayerWorker()
        w.submit('stop')
        self.assertIsNone(w.waiting)

    def test_a_writer_it_does_not_know(self):
        for text in (OLD.replace('daemon', 'demon'), NEW.replace('daemon', 'demon'),
                     NEW + '\n    def flush(self):\n        with self.lock:\n            self._wake()\n'):
            with self.assertRaises(AssertionError):
                kiln_threads.without('ad5x_resume.py', text)

    def test_other_modules_stay(self):
        self.assertEqual(kiln_threads.without('kiln_probe.py', OLD), OLD)


if __name__ == '__main__':
    unittest.main()
