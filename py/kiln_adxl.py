# SPDX-License-Identifier: GPL-3.0-or-later
# The FLSun V400's accelerometer board on Kiln OS, in the simulator: what
# the printer's system does around Klipper for it.
#
# On the printer the board's Klipper firmware is checked, flashed and put
# back by kiln-flsun-adxl, a program that runs as root: before Klipper
# starts (S60kiln-flsun-mcu: "boot") and when the on-screen prompt asks for
# it (the root agent's request "adxl-flash", /usr/lib/kiln/device/
# adxl-flash). The browser runs no programs, so here Kiln's own tool, the
# file as the image has it (py/stage.sh), runs in klippy's Python:
#
#  - its Klipper link (reactor, serialhdl) runs inside the reactor that is
#    there, as one more long task, on the emulated board's own USB port;
#  - its clock is the printer's;
#  - whether Klipper holds the board is read from klippy's own ports (the
#    tool looks in /proc);
#  - what it prints goes to the page (the printer shows it on its
#    touchscreen) and to the log file, as on the printer.
#
# Everything it does to the board, it does over the emulated USB: read the
# flash, program it, load and start its RAM flasher.
#
# The board in WebAssembly (no dump of FLSun's firmware: mcu/build.sh adxl)
# is Klipper's code without a chip around it: nothing to read or flash, and
# its config comes from the page. None of this runs for it.
#
# This file may be distributed under the terms of the GNU GPLv3 license.
import json, logging, os, sys, time, types

import js
import kiln_shims

LIB = '/usr/lib/kiln-flsun-mcu'
TOOL = LIB + '/kiln_flsun_adxl.py'
AGENT_DIR = '/data/ad5x/kiln-update'
REQUEST = os.path.join(AGENT_DIR, 'adxl-flash')
ROLLBACK = os.path.join(AGENT_DIR, 'adxl-rollback') # (over SSH on the printer)
# "Keep stock" at the prompt (kiln_flsun_mcu.py)
KEEP = '/home/klipper/printer_data/.kiln-adxl-keep'
PID = '/run/kiln-adxl-flash.pid'
LOG = '/kiln/adxl-flash.out'
TITLE = 'Accelerometer firmware - do not unplug it'
SETTLE = 3.  # the board has its firmware's USB up long before Klipper starts

_tool = [None]
_state = {'busy': False}


class _Reactor:
    """The tool's own reactor: a guest of the one running"""
    def __init__(self):
        self._r = kiln_shims._reactor[0]
        self._ended = False
    def __getattr__(self, name):
        return getattr(self._r, name)
    def run(self):
        kiln_shims._wait(lambda: self._ended, None, 0.005)
    def end(self):
        self._ended = True


def _no_chip():
    return bool(getattr(js.kilnHost, 'adxlNoChip', False))


def _load():
    if _tool[0] is not None:
        return _tool[0]
    base = time.time() - kiln_shims._now()
    clock = kiln_shims._module('time', time, sleep=kiln_shims._sleep,
                               monotonic=kiln_shims._now,
                               time=lambda: base + kiln_shims._now())
    here = {'time': clock, 'reactor': types.SimpleNamespace(Reactor=_Reactor)}
    def _import(name, globals=None, locals=None, fromlist=(), level=0):
        if not level and name in here:
            return here[name]
        return __import__(name, globals, locals, fromlist, level)
    m = types.ModuleType('kiln_flsun_adxl')
    m.__file__ = TOOL
    m.__builtins__ = dict(kiln_shims._BUILTINS, __import__=_import)
    path = list(sys.path)
    with open(TOOL) as f:
        exec(compile(f.read(), TOOL, 'exec'), m.__dict__)
    sys.path[:] = path      # (it adds the printer's klippy)
    def held(dev):
        for sr in getattr(kiln_shims._reactor[0], 'serial_readers', ()):
            if getattr(sr.serial_dev, 'port', None) == dev:
                return os.getpid()
        return None
    m.held = held
    m.boot_status = m.status    # (a child process with a time limit)
    m.say = _say
    _tool[0] = m
    return m


def _say(msg):
    logging.info('kiln-flsun-adxl: %s', msg)
    if _state['busy']:
        try:
            with open(LOG, 'a') as f:
                f.write(msg + '\n')
        except OSError:
            pass
        _screen(msg)


def _screen(line):
    show = getattr(js.kilnHost, 'screenLog', None)
    if show is not None:
        show(TITLE, line)


def _report(m):
    """What the check found, for the page's Peripherals card"""
    tell = getattr(js.kilnHost, 'adxlState', None)
    if tell is None:
        return
    try:
        with open(m.STATE_JSON) as f:
            tell(f.read())
    except OSError:
        pass
    _files()


def _files():
    """The printer's files about the board, for the page to keep"""
    tell = getattr(js.kilnHost, 'adxlFiles', None)
    if tell is not None:
        tell()


def boot(reactor):
    """S60kiln-flsun-mcu's part, before the first klippy starts"""
    if not os.path.exists(TOOL) or _no_chip():
        return
    def run(eventtime):
        try:
            m = _load()
            if getattr(js.kilnHost, 'adxlPlugged', False):
                kiln_shims._wait(m.find_device, SETTLE)
            m.cmd_boot([])
            _report(m)
        except Exception:
            logging.exception('kiln-flsun-adxl boot')
        finally:
            reactor.end()
    kiln_shims.attach(reactor)
    reactor.register_callback(run)
    reactor.run()


def attach(printer):
    """The root agent's part, for a klippy that starts"""
    if not os.path.exists(TOOL):
        return
    os.makedirs(AGENT_DIR, exist_ok=True)
    _done()
    reactor = printer.get_reactor()
    kept = [os.path.exists(KEEP)]
    def look(eventtime):
        if os.path.exists(KEEP) != kept[0]:
            kept[0] = not kept[0]
            _files()
        for path, cmd in ((REQUEST, 'cmd_flash'), (ROLLBACK, 'cmd_rollback')):
            if os.path.exists(path) and not _state['busy']:
                os.remove(path)
                if _no_chip():
                    continue
                if _printing(printer, eventtime):
                    logging.info('accelerometer flash refused: a print runs')
                    continue
                if path == ROLLBACK and _let_go(printer):
                    # Klipper has the board: restarted without its config
                    # first, as over SSH; the request waits for that start
                    with open(path, 'w') as f:
                        f.write('rollback\n')
                    continue
                _state['busy'] = True
                reactor.register_callback(
                    lambda e, cmd=cmd: _flash(printer, cmd))
        return eventtime + 0.5
    reactor.register_timer(look, reactor.NOW)


def _let_go(printer):
    m = _load()
    dev = m.find_device()
    if dev is None or m.held(dev) is None:
        return False
    m.remove_config()
    printer.lookup_object('gcode').request_restart('restart')
    return True


def _printing(printer, eventtime):
    ps = printer.lookup_object('print_stats', None)
    return ps is not None and ps.get_status(eventtime)['state'] in (
        'printing', 'paused')


def _flash(printer, cmd):
    # the PID file and its process, as Klipper's module looks for them
    proc = '/proc/%d' % os.getpid()
    os.makedirs(os.path.dirname(LOG), exist_ok=True)
    os.makedirs(os.path.dirname(PID), exist_ok=True)
    with open(PID, 'w') as f:
        f.write('%d\n' % os.getpid())
    try:
        os.mkdir(proc)
    except OSError:
        pass
    with open(LOG, 'w') as f:
        f.write('== kiln-flsun-adxl %s\n' % cmd[4:])
    m = _load()
    try:
        try:
            rc = getattr(m, cmd)(['--yes'])
        except m.Fail as e:
            _say('kiln-flsun-adxl: %s' % e)
            rc = 1
        except Exception as e:
            logging.exception('kiln-flsun-adxl')
            _say('kiln-flsun-adxl: %s' % e)
            rc = 1
        _say('== exit %d' % rc)
        _report(m)
    finally:
        _done()
    if _printing(printer, printer.get_reactor().monotonic()):
        logging.info('a print runs: restart Klipper after it')
        return
    # Klipper reads the board's config (or its removal) at a restart
    printer.lookup_object('gcode').request_restart('restart')


def _done():
    _state['busy'] = False
    try:
        os.remove(PID)
    except OSError:
        pass
    try:
        os.rmdir('/proc/%d' % os.getpid())
    except OSError:
        pass
    end = getattr(js.kilnHost, 'screenLog', None)
    if end is not None:
        end('', None)
