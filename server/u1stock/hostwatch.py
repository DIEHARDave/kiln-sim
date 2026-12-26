#!/usr/bin/env python3
# Kiln simulator: says when this machine itself ran slow. The boards and the
# VM's clock follow the wall, so when the machine under them loses its CPU for
# a while (another VM on the same hypervisor, a suspended host), klippy in the
# VM gets less done per second than the printer's would and can miss a
# motor's time: "Timer too close" that no printer would show. Nothing in the
# VM tells: there it looks as if every process needed several times its CPU.
#
# Once a second a fixed piece of work is timed against the usual time for it;
# an oversleep counts as well. The work is some 25 ms long: a hypervisor takes
# the CPU away in slices, and shorter work fits between two of them. usage: hostwatch.py [--log FILE]
import argparse
import collections
import logging
import statistics
import time

EVERY = 1.0     # s between two looks
WORK = 600000   # additions, some 25 ms
SLOW = 3.0      # times the usual
LATE = 0.5      # s overslept


def work():
    t = time.perf_counter()
    n = 0
    for i in range(WORK):
        n += i
    return time.perf_counter() - t


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--log')
    a = ap.parse_args()
    logging.basicConfig(level=logging.INFO, format='%(asctime)s %(message)s', filename=a.log)
    usual = collections.deque([work() for _ in range(20)], maxlen=300)
    logging.info("hostwatch: the usual piece of work takes %.2f ms",
                 statistics.median(usual) * 1e3)
    since, worst, late, calm = None, 0.0, 0.0, 0
    while True:
        t = time.monotonic()
        time.sleep(EVERY)
        over = time.monotonic() - t - EVERY
        took = work()
        times = took / statistics.median(usual)
        if times < SLOW and over < LATE:
            usual.append(took)
            calm += 1
            if since is not None and calm >= 4:
                logging.warning("hostwatch: normal again after %.0f s (up to %.1f times slower,"
                                " %.1f s without running at once)",
                                time.monotonic() - since - 4 * EVERY, worst, late)
                since = None
            continue
        calm = 0
        if since is None:
            since, worst, late = t, 0.0, 0.0
            logging.warning("hostwatch: this machine runs slow (%.1f times the usual time, %.1f s"
                            " overslept): timing faults in the VM from now on say nothing about"
                            " its firmware", times, over)
        worst, late = max(worst, times), max(late, over)


if __name__ == '__main__':
    main()
