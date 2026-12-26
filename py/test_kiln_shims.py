# kiln_shims.py: an add-on's threads, locks and queues on a reactor
#   python3 -m unittest discover py
# The reactor here has klippy's register_callback() and pause(), its
# greenlets real threads of which one runs at a time, and a clock that
# moves only when all of them wait.
#
# This file may be distributed under the terms of the GNU GPLv3 license.
import heapq
import os
import sys
import tempfile
import textwrap
import threading
import types
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)


def _stub(name, **attrs):
    m = types.ModuleType(name)
    m.__dict__.update(attrs)
    return m


with mock.patch.dict(sys.modules, {
        'js': _stub('js', kilnHost=types.SimpleNamespace()),
        'pyodide': _stub('pyodide'),
        'pyodide.ffi': _stub('pyodide.ffi', run_sync=None, to_js=None),
        'greenlet': _stub('greenlet', getcurrent=threading.current_thread)}):
    import kiln_shims as shims


class Reactor:
    def __init__(self):
        self.now, self.seq, self.due = 100., 0, []
        self.done = threading.Semaphore(0)

    def monotonic(self):
        return self.now

    def _at(self, t, wake):
        self.seq += 1
        heapq.heappush(self.due, (t, self.seq, wake))

    def _next(self):
        if not self.due:
            return self.done.release()
        t, _, wake = heapq.heappop(self.due)
        self.now = max(self.now, t)
        wake()

    def register_callback(self, cb):
        def run():
            try:
                cb(self.now)
            finally:
                self._next()
        self._at(self.now, threading.Thread(target=run, daemon=True).start)

    def pause(self, t):
        me = threading.Semaphore(0)
        self._at(t, me.release)
        self._next()
        me.acquire()
        return self.now


class OnTheReactor(unittest.TestCase):
    """(no tests of its own)"""
    def setUp(self):
        self.r = Reactor()
        shims.attach(self.r)

    def run_all(self, *fns):
        """Each fn as a thread of the reactor's, to their end"""
        failed = []

        def guard(fn):
            def run(eventtime):
                try:
                    fn()
                except BaseException as e:
                    failed.append(e)
            return run
        for fn in fns:
            self.r.register_callback(guard(fn))
        self.r._next()
        self.assertTrue(self.r.done.acquire(timeout=20), 'stuck')
        if failed:
            raise failed[0]


class Threads(OnTheReactor):
    def test_a_lock_keeps_others_out(self):
        lock, log = shims.Lock(), []

        def work(name):
            def run():
                with lock:
                    log.append(name + ' in')
                    shims._sleep(1.)
                    log.append(name + ' out')
            return run
        self.run_all(work('a'), work('b'))
        self.assertEqual(log, ['a in', 'a out', 'b in', 'b out'])
        self.assertFalse(lock.locked())

    def test_a_lock_can_be_tried(self):
        lock, got = shims.Lock(), []

        def holder():
            with lock:
                shims._sleep(1.)

        def other():
            got.append(lock.acquire(False))
            start = self.r.now
            got.append(lock.acquire(timeout=0.5))
            got.append(round(self.r.now - start, 3))
            got.append(lock.acquire(timeout=5))
            lock.release()
            self.assertRaises(RuntimeError, lock.release)
            self.assertRaises(ValueError, lock.acquire, False, 1)
        self.run_all(holder, other)
        self.assertEqual(got, [False, False, 0.5, True])

    def test_an_rlock_is_its_owners(self):
        lock, log = shims.RLock(), []

        def owner():
            with lock:
                with lock:
                    shims._sleep(1.)
                shims._sleep(1.)
                log.append('owner')

        def other():
            self.assertRaises(RuntimeError, lock.release)
            self.assertFalse(lock.acquire(blocking=False))
            with lock:
                log.append('other')
        self.run_all(owner, other)
        self.assertEqual(log, ['owner', 'other'])

    def test_a_condition_gives_its_lock_back_while_it_waits(self):
        for lock in (None, shims.Lock(), shims.RLock()):
            cond, items, log = shims.Condition(lock), [], []

            def taker():
                with cond:
                    while not items:
                        cond.wait()
                    # the lock is held again
                    self.assertTrue(cond._lock.locked())
                    log.append(items.pop())

            def giver():
                shims._sleep(1.)
                with cond:
                    items.append('x')
                    cond.notify()
                    shims._sleep(1.)
                    log.append('given')
            self.run_all(taker, giver)
            self.assertEqual(log, ['given', 'x'])
            self.assertFalse(cond._lock.locked())

    def test_a_condition_wakes_as_many_as_asked(self):
        cond, woken = shims.Condition(), []

        def waiter():
            with cond:
                woken.append(cond.wait(timeout=2.))

        def giver():
            shims._sleep(1.)
            with cond:
                cond.notify(2)
        self.run_all(waiter, waiter, waiter, giver)
        self.assertEqual(woken, [True, True, False])
        self.assertRaises(RuntimeError, cond.wait)
        self.assertRaises(RuntimeError, cond.notify)

    def test_wait_for(self):
        cond, seen = shims.Condition(), []

        def waiter():
            with cond:
                seen.append(cond.wait_for(lambda: self.r.now > 101.5, timeout=5))
                seen.append(cond.wait_for(lambda: False, timeout=1))

        def giver():
            for _ in range(3):
                shims._sleep(1.)
                with cond:
                    cond.notify_all()
        self.run_all(waiter, giver)
        self.assertEqual(seen, [True, False])

    def test_a_queue_with_a_size(self):
        q, got = shims.queue_mod.Queue(maxsize=1), []

        def put():
            q.put(1)
            self.assertRaises(shims.queue_mod.Full, q.put, 2, timeout=0.5)
            q.put(2)
            q.join()
            got.append('all done')

        def get():
            shims._sleep(1.)
            for _ in range(2):
                got.append(q.get())
                shims._sleep(1.)
                q.task_done()
            self.assertRaises(shims.queue_mod.Empty, q.get, timeout=1)
        self.run_all(put, get)
        self.assertEqual(got[:2], [1, 2])
        self.assertIn('all done', got)

    def test_threads(self):
        log = []

        class Mine(shims.Thread):
            def run(self):
                shims._sleep(1.)
                log.append((self.name, shims.current_thread() is self))

        def main():
            t = Mine(name='mine')
            self.assertRaises(RuntimeError, t.join)
            t.start()
            t.join(0.5)
            self.assertTrue(t.is_alive())
            t.join()
            self.assertFalse(t.is_alive())
            self.assertRaises(RuntimeError, t.start)
            timer = shims.Timer(1., log.append, ['late'])
            timer.start()
            timer.cancel()
            shims.Timer(1., log.append, ['timer']).start()
        self.run_all(main)
        self.assertEqual(log, [('mine', True), 'timer'])


class Imports(OnTheReactor):
    """An add-on's module, however it imports them"""

    def addon(self, name, text):
        d = tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        path = os.path.join(d.name, name + '.py')
        with open(path, 'w') as f:
            f.write(textwrap.dedent(text))
        sys.path.insert(0, d.name)
        self.addCleanup(sys.path.remove, d.name)
        wanted = mock.patch.object(shims, 'PATCHED', ('kiln_addon',))
        wanted.start()
        self.addCleanup(wanted.stop)
        finder = shims._Finder()
        sys.meta_path.insert(0, finder)
        self.addCleanup(sys.meta_path.remove, finder)
        self.addCleanup(sys.modules.pop, name, None)
        return __import__(name)

    def test_from_imports_and_subclasses(self):
        m = self.addon('kiln_addon_a', '''
            import threading as th
            from threading import Condition, Lock, RLock, Thread
            from queue import Queue
            from time import monotonic, sleep
            lock = Lock()

            class Worker(Thread):
                def __init__(self, out):
                    super().__init__(daemon=True)
                    self.out = out
                def run(self):
                    sleep(1)
                    self.out.put(monotonic())

            def lazy():
                import select, termios
                from threading import Event
                return select, termios, Event
        ''')
        self.assertIs(m.Thread, shims.Thread)
        self.assertIs(m.th, shims.threading_mod)
        self.assertIs(m.RLock, shims.RLock)
        self.assertEqual(m.lazy(), (shims.select_mod, shims.termios_mod, shims.Event))
        out = m.Queue()
        self.run_all(lambda: m.Worker(out).start())
        self.assertAlmostEqual(out.get_nowait(), 101., 3)

    def test_python_s_own_modules_stay_as_they_are(self):
        import concurrent.futures.thread as before
        self.addon('kiln_addon_b', 'import concurrent.futures, logging, threading\n')
        self.assertIs(before.threading, threading)
        self.assertIs(sys.modules['threading'], threading)


if __name__ == '__main__':
    unittest.main()
