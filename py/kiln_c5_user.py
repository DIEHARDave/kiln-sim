# SPDX-License-Identifier: GPL-3.0-or-later
# The simulated Creator 5 Pro's own config files (printer_data/config/),
# from Kiln OS's first-boot templates, with what an owner of that printer
# has set:
#  - printer.cfg: Kiln's, with the tool change switched on the way
#    toolchanger.cfg's header says (its include, [creator5_toolchange]
#    enable: True, dry_run: False);
#  - unit.cfg: Kiln's default, with the docks' positions in _KILN_UNIT as
#    ad5x-unit-cfg imports stock's (dock_x_t<n>, dock_y_t<n>): the
#    simulated printer's (src/emu/c5docks.js DOCKS);
#  - variables.cfg: each tool's offset as creator5_nozzle_floor saves it
#    (tool_offset_t<n> = [x, y, z], z the nozzle's drop below the pin: the
#    simulated tools hang 3 mm below it).
#
# usage: python3 kiln_c5_user.py <klipper/creator5 dir> <c5docks.js> <out dir>
#
# Copyright (C) 2026  Hunter Laux

import os
import re
import sys

SRC, DOCKS_JS, OUT = sys.argv[1:4]
NOZZLE_DROP = 3.0

docks = re.search(r'export const DOCKS = Object\.freeze\(\[(.*?)\]\);',
                  open(DOCKS_JS).read(), re.S).group(1)
docks = [tuple(float(v) for v in m)
         for m in re.findall(r'\[\s*([\d.]+),\s*([\d.]+)\s*\]', docks)]
assert len(docks) == 4, docks

printer = open(os.path.join(SRC, 'printer.cfg')).read()
mark = '# Per-printer calibration'
assert mark in printer
printer = printer.replace(mark, '''\
# Tool changes in prints (toolchanger.cfg): switched on by this printer's
# owner (the simulator)
[include /usr/share/kiln/klipper/creator5/toolchanger.cfg]
[creator5_toolchange]
enable: True
dry_run: False

''' + mark, 1)
open(os.path.join(OUT, 'printer.cfg'), 'w').write(printer)

unit = open(os.path.join(SRC, 'unit.cfg')).read()
lines = ''.join(
    '# the simulated printer\'s dock %d (src/emu/c5docks.js)\n'
    'variable_dock_x_t%d: %s\nvariable_dock_y_t%d: %s\n' % (n, n, x, n, y)
    for n, (x, y) in enumerate(docks))
unit, count = re.subn(r'^(\[gcode_macro _KILN_UNIT\]\n(?:.*\n)*?)(gcode:)',
                      lambda m: m.group(1) + lines + m.group(2), unit,
                      count=1, flags=re.M)
assert count == 1
open(os.path.join(OUT, 'unit.cfg'), 'w').write(unit)

open(os.path.join(OUT, 'variables.cfg'), 'w').write(
    '[Variables]\n' + ''.join('tool_offset_t%d = [0.0, 0.0, %.1f]\n'
                              % (n, NOZZLE_DROP) for n in range(4)))
print('printer.cfg, unit.cfg, variables.cfg in', OUT)
