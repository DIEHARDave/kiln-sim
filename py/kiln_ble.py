# SPDX-License-Identifier: GPL-3.0-or-later
# LaneTag for Klipper's Bluetooth scale (lanetag/bluetooth_scale.py) in the
# simulator. There is no BlueZ here, so only its radio is replaced: the
# page's scale (src/emu/blescale.js, a Renpho ES-SNG01 sending real weight
# frames) stands in for bluetoothd, and the plugin's own tracker decodes
# them, keeps the pan, the link and the tare as on a printer. Whether the
# printer has a Bluetooth adapter and which kernel it runs come from the
# Peripherals card (the V400's Speeder Pad has Bluetooth under the mainline
# kernel only; under FLSun's 4.9 none, which NFC_STATUS says).
#
# This file may be distributed under the terms of the GNU GPLv3 license.
import logging
import sys

import js

import kiln_shims

RENPHO_SERVICE = '00001a10-0000-1000-8000-00805f9b34fb'


def _host():
    """The page's scale (worker: kilnHost.bleScale), None without one"""
    scale = getattr(js.kilnHost, 'bleScale', None)
    return scale if scale is not None and not getattr(scale, 'is_undefined', False) else None


class SimDriver(object):
    """The radio for one BluetoothScale: the page's scale, looked at every
    STEP seconds of the printer's clock (the plugin's tracker as BlueZ
    would feed it: heard, linked, its frames, gone)."""
    STEP = 0.25

    def __init__(self, tracker):
        self.tracker = tracker
        self._stop = False
        self._retarget = False
        self._linked = False

    def run(self):
        t = self.tracker
        t.searching('hci0')
        while not self._stop:
            scale = _host()
            present = bool(scale is not None and scale.present)
            if self._linked and (not present or self._retarget):
                self._linked = False
                t.link_down()
            self._retarget = False
            if not self._linked and present:
                t.searching('hci0')
                name, address = str(scale.name), str(scale.address)
                if t.advert(address, name, int(scale.rssi), [RENPHO_SERVICE], [0x1A10]):
                    t.connecting(address, name)
                    t.connected(None, can_write_tare=True)
                    self._linked = True
                    logging.info('kiln-sim: Bluetooth scale %s linked', name)
            if self._linked:
                for frame in scale.take().to_py():
                    t.data(bytes(bytearray(frame)))
            t.tick()
            kiln_shims.time_mod.sleep(self.STEP)

    def stop(self):
        self._stop = True

    def retarget(self):
        self._retarget = True

    def tare(self):
        scale = _host()
        if scale is None or not self._linked:
            return 'the scale is not connected'
        scale.tare()
        return ''


def patch():
    """After lanetag's modules loaded (py/kiln_lanetag.py): its radio, the
    adapter check and the kernel check are the simulator's."""
    bs = sys.modules.get('lanetag.bluetooth_scale')
    if bs is None:
        return          # a lanetag-klipper without a Bluetooth scale
    plugin = sys.modules.get('lanetag.klipper_plugin')

    def start(self):
        if self._thread is not None:
            return
        self._driver = SimDriver(self.tracker)
        self._thread = kiln_shims.Thread(target=self._driver.run, name='lanetag_klipper bluetooth scale (sim)')
        self._thread.daemon = True
        self._thread.start()

    def adapters(root=None):
        return ['hci0'] if bool(getattr(js.kilnHost, 'bleAdapter', False)) else []

    original = bs.speeder_pad_note

    def speeder_pad_note(release=None):
        if release is None:
            release = str(getattr(js.kilnHost, 'kernelRelease', '') or '7.3.0-kiln-v400')
        return original(release)

    bs.BluetoothScale.start = start
    bs.adapters = adapters
    bs.speeder_pad_note = speeder_pad_note
    if plugin is not None and hasattr(plugin, 'bluetooth_adapters'):
        plugin.bluetooth_adapters = adapters
    logging.info('kiln-sim: LaneTag for Klipper\'s Bluetooth scale runs on the page\'s scale')
