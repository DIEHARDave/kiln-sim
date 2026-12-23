# SPDX-License-Identifier: GPL-3.0-or-later
# ff-vds (the Flashforge VDS dryer's plugin, Kiln OS lists it as ff-vds) in
# the simulator: the plugin as it is, from its folder where Kiln OS installs
# it (/data/ad5x/plugins/ff-vds), with the simulator's threads, clock,
# select, termios and fcntl (py/kiln_shims.py) in place of the host's. Its
# port is the page's VDS (src/emu/vds.js).
#
# extras/ff_vds.py (this simulator's, staged by py/stage.sh) calls
# load_config() here in place of the plugin's own entry point.
#
# This file may be distributed under the terms of the GNU GPLv3 license.
import importlib, logging, os, pkgutil, sys

import kiln_shims

PLUGIN = '/data/ad5x/plugins/ff-vds'


def load_config(config):
    kiln_shims.attach(config.get_printer().get_reactor())
    kiln_shims.install()
    path = os.path.join(PLUGIN, 'python')
    if path not in sys.path:
        sys.path.insert(0, path)
    # Klipper keeps modules over a RESTART: the package anew each time (as
    # the plugin's own entry point does), patched before it runs
    for name in list(sys.modules):
        if name == 'ffvds' or name.startswith('ffvds.'):
            del sys.modules[name]
    import ffvds
    for info in pkgutil.walk_packages(ffvds.__path__, 'ffvds.'):
        try:
            importlib.import_module(info.name)
        except Exception as exc:
            logging.info('ff_vds (sim): %s not loaded: %s', info.name, exc)
    for name, module in list(sys.modules.items()):
        if module is not None and (name == 'ffvds' or name.startswith('ffvds.')):
            kiln_shims.patch(module)
    from ffvds import vds
    return vds.load_config(config, 'kiln')
