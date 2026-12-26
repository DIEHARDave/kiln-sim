# SPDX-License-Identifier: GPL-3.0-or-later
# Kiln's extras that start a thread of their own, without one: Pyodide has
# no threads. What the thread would do is done where it would be woken, by
# the module's own code. For the config generators beside this file
# (kiln_flsun_config.py and others), with Kiln v1.3.0's modules and
# v1.3.1's.
#
# This file may be distributed under the terms of the GNU GPLv3 license.
import re


def _started(body, target):
    """Where a module starts its thread if there is none and wakes it"""
    return re.compile(
        r'^( +)if self\.thread is None:\n'
        r'\1    self\.thread = threading\.Thread\(\s*target=self\.%s,\s*name="%s"\)\n'
        r'\1    self\.thread\.daemon = True\n'
        r'\1    self\.thread\.start\(\)\n'
        r'\1self\.cond\.notify_all\(\)\n' % (target, body), re.M)


# StateWriter: _run() ends once nothing is due when it is stopping
WORK = '''    def _work(self):
        # simulator: no threads, what is due is done here and now
        stopping, self.stopping = self.stopping, True
        try:
            self._run()
        finally:
            self.stopping = stopping

'''


def resume(text):
    """ad5x_resume.py: the state file written and removed at once"""
    start = _started('ad5x_resume-writer', '_run')
    assert len(start.findall(text)) == 1, 'ad5x_resume: its writer changed'
    wake = re.search(r'^    def _wake\(self\):\n(?: {8}#.*\n)*', text, re.M)
    if wake and start.match(text, wake.end()):
        # v1.3.1: submit() and remove() wake it, the lock held
        text = text[:wake.start()] + WORK.rstrip('\n') + '\n' + text[start.match(text, wake.end()).end():]
        text, n = re.subn(r'^            self\._wake\(\)\n', '        self._work()\n', text, flags=re.M)
        assert n == 2 and '_wake' not in text, 'ad5x_resume: its writer changed'
        return text
    # v1.3.0: submit() starts it, the lock held; the module removes the
    # file itself
    text = start.sub('        self._work()\n', text)
    text, n = re.subn(r'^(?=    def clear\(self\):\n)', lambda m: WORK, text, flags=re.M)
    assert n == 1, 'ad5x_resume: its writer changed'
    return text


def sound(text):
    """ad5x_sound.py: no speaker, so no player (SOUND_STOP starts one)"""
    text, n = _started('ad5x_sound', '_run').subn(
        '            # simulator: no speaker, no player\n'
        '            self.waiting = None\n', text)
    assert n == 1, 'ad5x_sound: its player changed'
    return text


FIXES = {'ad5x_resume.py': resume, 'ad5x_sound.py': sound}


def without(name, text):
    """The module `name`'s text, as the simulator runs it"""
    return FIXES[name](text) if name in FIXES else text
