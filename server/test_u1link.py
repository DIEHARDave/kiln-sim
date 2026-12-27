#!/usr/bin/env python3
# u1stock/u1link.py: the boards' clock against the wall's on a busy machine
#
# This file may be distributed under the terms of the GNU GPLv3 license.
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), 'u1stock'))
import u1link  # noqa: E402

STEP = 0.001


class Pacing(unittest.TestCase):
    def run_it(self, stalls, end, rate=0.2):
        """Boards that keep up but for `stalls` {wall time: seconds}: their
        lag behind the wall (s of theirs) after each step, by wall time"""
        pace, wall, now, seen = u1link.Pace(0., 0., rate), 0., 0., []
        stalls = sorted(stalls.items())
        while wall < end:
            step = now + STEP
            wall += max(pace.check(now, step, wall), 0.) + 1e-5
            if stalls and wall >= stalls[0][0]:
                wall += stalls.pop(0)[1]
            now = step
            seen.append((wall, wall * rate - now))
        return pace, seen

    def test_the_walls_rate(self):
        _, seen = self.run_it({}, 20.)
        self.assertLess(max(lag for _, lag in seen), 0.002)

    def test_many_lags_leave_no_drift(self):
        # 0.6 s a minute, as on a busy ai-apps2: dropped, that was 1 %
        pace, seen = self.run_it({t + .5: .05 for t in range(0, 300, 5)}, 300.)
        self.assertLess(max(lag for _, lag in seen), 0.015)
        self.assertEqual(pace.lost, 0.)

    def test_a_lag_is_made_up_slowly(self):
        _, seen = self.run_it({10.: .5}, 60.)
        self.assertGreater(max(lag for _, lag in seen), 0.09)
        self.assertLess(seen[-1][1], 0.002)
        after = [(w, w * .2 - lag) for w, lag in seen if w > 10.6]
        for (w0, v0), (w1, v1) in zip(after[::200], after[200::200]):
            self.assertLess((v1 - v0) / (w1 - w0), .2 * 1.03)

    def test_a_long_stop_is_given_up(self):
        pace, seen = self.run_it({10.: 30.}, 60.)
        self.assertGreater(pace.lost, 29.)
        self.assertGreater(seen[-1][1], 5.)


if __name__ == '__main__':
    unittest.main()
