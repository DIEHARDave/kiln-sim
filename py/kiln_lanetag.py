# SPDX-License-Identifier: GPL-3.0-or-later
# LaneTag for Klipper (lanetag-klipper, the plugin Kiln OS lists as
# lanetag_klipper) in the simulator: the plugin as it is, from its
# folder where Kiln OS installs it (/data/ad5x/plugins/lanetag_klipper),
# with the simulator's threads, clock, select, termios, fcntl and urllib
# (py/kiln_shims.py) in place of the host's, and the page's Bluetooth scale
# in place of BlueZ (py/kiln_ble.py).
#
# extras/lanetag_klipper.py (this simulator's, staged by py/stage.sh)
# calls load_config() here in place of the plugin's own entry point.
#
# This file may be distributed under the terms of the GNU GPLv3 license.
import importlib, logging, os, pkgutil, sys

import kiln_shims

PLUGIN = '/data/ad5x/plugins/lanetag_klipper'


def load_config(config):
    kiln_shims.attach(config.get_printer().get_reactor())
    kiln_shims.install()
    path = os.path.join(PLUGIN, 'python')
    if path not in sys.path:
        sys.path.insert(0, path)
    # Klipper keeps modules over a RESTART: the package anew each time (as
    # the plugin's own entry point does), patched before it runs
    for name in list(sys.modules):
        if name == 'lanetag' or name.startswith('lanetag.'):
            del sys.modules[name]
    import lanetag
    for info in pkgutil.walk_packages(lanetag.__path__, 'lanetag.'):
        try:
            importlib.import_module(info.name)
        except Exception as exc:
            logging.info('lanetag_klipper (sim): %s not loaded: %s', info.name, exc)
    for name, module in list(sys.modules.items()):
        if module is not None and (name == 'lanetag' or name.startswith('lanetag.')):
            kiln_shims.patch(module)
    # its Bluetooth scale on the page's scale, not BlueZ (py/kiln_ble.py)
    import kiln_ble
    kiln_ble.patch()
    from lanetag import klipper_plugin
    return klipper_plugin.load_config(config, 'kiln')
