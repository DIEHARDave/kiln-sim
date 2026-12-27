#!/usr/bin/env python3
# Kiln simulator, klippy in the U1's SoC VM: the five emulated boards (native
# QEMUs in lockstep, kiln_u1.c) paced to wall time, their serial lines joined
# to the VM's virtio console ports.
#
# The boards run in lockstep (KILN_BRIDGE pages, as py/native/kiln_native.py
# runs them for its klippy): this process lets them run QUANTUM at a time and
# holds their clock to the wall's, as a real MCU's is. (Left to run free, a
# board's clock runs ahead of the wall whenever its firmware is busy, and
# klippy's clock sync fails.) Each board's UART comes out of its page's rings;
# the VM's port n connects to <vm dir>/mcu<n>.sock:
#
#   main  mcu0.sock  hvc0 = /dev/ttyS6 (klippy's [mcu])
#   e0-e3 mcu1-4.sock  hvc1-4 = the hub's USB ports 1.3 1.4 1.2 1.1
#
# What the board sends goes to the VM as fast as the VM takes it; past what
# it can take, only the newest KEEP bytes wait. A line nobody reads (klippy
# not running, the tty closed) loses what comes in, as on the printer:
# without that, the klippy that opens a port later would parse megabytes of
# old reports before its connect timeout.
#
# The page's Peripherals card (lanes, cover, plate, tags, power) reaches the
# boards as in kiln_native.py: U1Controls, its HTTP server on --control-port.
#
# usage: u1link.py --bridge-dir R --vm-dir D [--pace 1.0] [--control-port N]
#                  [--keep FILE]
import argparse
import logging
import os
import select
import socket
import sys
import time

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)),
                                '..', '..', 'py', 'native'))
import kiln_native as kn  # noqa: E402

KEEP = 16384
SNDBUF = 4096
FINE = 0.00025     # s: the boards' step while the VM talks (its bytes' latency)
ACTIVE = 0.004     # s: how long after the VM's bytes the steps stay that short
CATCH_UP = 0.02    # s: lag the boards make up at once (klippy's timing windows are 25 ms+)
REPAY = 0.02       # longer lag is made up slowly: this much faster than the wall
MAX_DEBT = 2.0     # s: more than this is not made up (this machine stood still)
NAMES = ('main', 'e0', 'e1', 'e2', 'e3')


class Pace:
    """When the boards' clock may reach a time: at the wall's rate, `pace`.

    A lag over CATCH_UP (the boards took longer than the wall for a while) is
    neither made up at once nor dropped. A real MCU's clock never jumps
    ahead: klippy predicts it, and a clock that catches up a lot lands its
    scheduled events in the past (Timer too close). Dropped, lag after lag on
    a busy machine made the boards' clocks 0.5 % slow for minutes: klippy's
    commands came 84 ms late, the same fault. So the clock runs REPAY faster
    until it is back at the wall's."""

    def __init__(self, virt, wall, pace):
        self.pace, self.fast = pace, pace * (1. + REPAY)
        self.virt0, self.wall0 = virt, wall     # the wall's line
        self.virt1, self.wall1 = virt, wall     # the line back to it
        self.late = 0.      # wall time made up slowly since the last report
        self.lost = 0.      # and given up

    def due(self, wall):
        """The boards' time at the wall's `wall`"""
        return min(self.virt0 + (wall - self.wall0) * self.pace,
                   self.virt1 + (wall - self.wall1) * self.fast)

    def lead(self, virt, wall):
        """Wall time until the boards may be at `virt` (negative: late)"""
        return max((virt - self.virt0) / self.pace + self.wall0,
                   (virt - self.virt1) / self.fast + self.wall1) - wall

    def check(self, now, step, wall):
        """The lead of `step`, the boards being at `now`: 0 when they were
        too far behind, and go on from here"""
        lead = self.lead(step, wall)
        if lead >= -CATCH_UP:
            return lead
        self.late += -lead
        self.virt1, self.wall1 = now, wall
        debt = (self.virt0 - now) / self.pace + wall - self.wall0
        if debt > MAX_DEBT:
            self.lost += debt
            self.virt0, self.wall0 = now, wall
        return 0.


class VmPort:
    """A board's UART as the VM's console port has it (kn.Port's place)"""

    def __init__(self, n, path):
        self.n = n
        if os.path.exists(path):
            os.unlink(path)
        self.listen = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.listen.bind(path)
        self.listen.listen(1)
        self.listen.setblocking(False)
        self.sock = None
        self.out = bytearray()   # the board's bytes the VM hasn't taken yet
        self.into = b''          # the VM's bytes the board's ring had no room for
        self.dropped = 0

    def accept(self):
        c, _ = self.listen.accept()
        self.close()
        c.setblocking(False)
        c.setsockopt(socket.SOL_SOCKET, socket.SO_SNDBUF, SNDBUF)
        self.sock = c
        logging.info("u1link: port %d: VM connected", self.n)

    def close(self):
        if self.sock is not None:
            self.sock.close()
            logging.info("u1link: port %d: VM gone", self.n)
        self.sock, self.into = None, b''
        self.out.clear()

    def to_board(self, board):
        if self.sock is None:
            return
        while True:
            if not self.into:
                try:
                    self.into = self.sock.recv(65536)
                except BlockingIOError:
                    return
                except OSError:
                    self.into = b''
                if not self.into:
                    self.close()
                    return
            n = board.write_rx(self.into)
            self.into = self.into[n:]
            if self.into:
                return

    def from_board(self, data):
        if self.sock is None:
            self.dropped += len(data)
            return
        self.out += data
        if len(self.out) > KEEP:
            cut = len(self.out) - KEEP
            del self.out[:cut]
            self.dropped += cut
        self.flush()

    def flush(self):
        if self.sock is None or not self.out:
            return
        try:
            n = self.sock.send(self.out)
            del self.out[:n]
        except BlockingIOError:
            pass
        except OSError:
            self.close()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--bridge-dir', required=True)
    ap.add_argument('--vm-dir', required=True)
    ap.add_argument('--pace', type=float, default=1.0)
    ap.add_argument('--control-port', type=int)
    ap.add_argument('--keep')
    a = ap.parse_args()
    logging.basicConfig(level=logging.INFO, format='%(asctime)s %(message)s')
    boards = [kn.Board(os.path.join(a.bridge_dir, n + '.kb'), n) for n in NAMES]
    ports = [VmPort(i, os.path.join(a.vm_dir, 'mcu%d.sock' % i)) for i in range(len(NAMES))]
    world = kn.U1Controls(boards[0], boards[1:], keep=a.keep)
    world.unplug = lambda: None
    if a.keep:
        world.load()
    logging.info("u1link: waiting for the boards")
    while not all(b.ready() for b in boards):
        time.sleep(0.05)
    if a.control_port:
        kn._control_server(a.control_port, world)
    logging.info("u1link: boards ready, pace %.2f", a.pace)
    listens = {p.listen: p for p in ports}
    emu_last = min(b.park_time() for b in boards) / 1e9
    last = time.monotonic()
    pace = Pace(emu_last, last, a.pace)
    active_until = 0.0
    while True:
        now = min(b.park_time() for b in boards) / 1e9
        step = now + (FINE if now < active_until else kn.QUANTUM)
        # hold the boards to the wall; the VM's bytes (or a new port) end
        # the wait: the boards take them now
        lead = pace.check(now, step, time.monotonic())
        socks = [p.sock for p in ports if p.sock is not None]
        writes = [p.sock for p in ports if p.sock is not None and p.out]
        r, w, _ = select.select(list(listens) + socks, writes, [], max(lead, 0))
        for s in r:
            if s in listens:
                listens[s].accept()
        for p in ports:
            if p.sock is not None and p.sock in w:
                p.flush()
        if any(s not in listens for s in r):
            active_until = now + ACTIVE
        # the VM's bytes never move the boards' clocks: they go in at the
        # wall's time, wherever in the step that is. (Stepping a whole
        # quantum on every byte ran the boards ahead through a burst and
        # stalled them after it; klippy's clock prediction reset, and a
        # head shut down in config with Timer too close.)
        due = pace.due(time.monotonic())
        if due < step:
            if now >= active_until or due - now < 20e-6:
                for b, p in zip(boards, ports):
                    p.to_board(b)
                if due - now < 20e-6:
                    time.sleep(20e-6 / a.pace)
                continue
            step = due
        for b, p in zip(boards, ports):
            p.to_board(b)
            b.resume(step * 1e9)
        for b in boards:
            b.parked()
        world.update()
        for b, p in zip(boards, ports):
            b.drop_events()
            if b.tx_pending():
                p.from_board(b.read_tx())
        t = time.monotonic()
        if t - last > 60:
            emu = min(b.park_time() for b in boards) / 1e9
            logging.info("u1link: %.3fx of wall (%.2f s late, %.2f s lost) the last %.0f s;"
                         " dropped (no reader) %s", (emu - emu_last) / (t - last), pace.late,
                         pace.lost, t - last, ' '.join('%d:%d' % (p.n, p.dropped) for p in ports))
            last, emu_last, pace.late, pace.lost = t, emu, 0.0, 0.0


if __name__ == '__main__':
    main()
