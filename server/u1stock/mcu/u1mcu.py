#!/usr/bin/env python3
# Kiln simulator, stock U1 VM: the printer's five MCUs as Snapmaker's
# systemUpgrade.sh sees them. The VM has no USB bus with the boards on it,
# so this answers for three tools, by the name it is called with:
#
#   lava_io    the MCU power and BOOT lines
#   lsusb      the boards: running (their firmware's own product string) or
#              in the chip's ROM boot loader (DFU)
#   dfu-util   writes a board's flash
#
# Each board has a flash file (/oem/sim/mcu/main, e0..e3; Snapmaker's
# firmware_MCU at first). A board that gets power with its BOOT line at 0
# comes up in DFU, else it runs its flash: only if the vector table fits
# the chip, and with the product string found in the image. So a wrong or
# broken MCU file fails here at the same check as on the printer.
#
# Only used when it is first in PATH (update-test.sh); nothing in the
# stock system is replaced.
import fcntl
import json
import os
import re
import shutil
import struct
import sys

D = os.environ.get('SIM_MCU_DIR', '/oem/sim/mcu')
STOCK = '/home/lava/firmware_MCU'
BOARDS = ['main', 'e0', 'e1', 'e2', 'e3']
FLASH = {'main': 1024 << 10, 'e0': 256 << 10, 'e1': 256 << 10,
         'e2': 256 << 10, 'e3': 256 << 10}
RAM = {'main': 224 << 10, 'e0': 32 << 10, 'e1': 32 << 10,
       'e2': 32 << 10, 'e3': 32 << 10}
PORT = {'e0': 3, 'e1': 4, 'e2': 2, 'e3': 1}     # on the heads' hub
PINS = ['MAIN_MCU_POWER', 'MAIN_MCU_BOOT', 'HEAD_MCU_POWER',
        'HEAD_MCU0_BOOT', 'HEAD_MCU1_BOOT', 'HEAD_MCU2_BOOT', 'HEAD_MCU3_BOOT']
DFU = '2e3c:df11'


def flash(b):
    return os.path.join(D, b)


def product(b, path=None):
    """the running firmware's USB product string, None if it can't run"""
    try:
        with open(path or flash(b), 'rb') as f:
            img = f.read()
        sp, reset = struct.unpack_from('<II', img)
    except (OSError, struct.error):
        return None
    if not (0x20000000 < sp <= 0x20000000 + RAM[b] and sp % 4 == 0
            and reset & 1 and 0x08000000 < reset < 0x08000000 + len(img)):
        return None
    text = img.decode('utf-16le', 'replace') + img[1:].decode('utf-16le', 'replace')
    m = re.search(r'((?:stm|at|gd)32[a-z0-9]+-[0-9a-zA-Z]+-[0-9a-zA-Z]+)', text)
    return m.group(1) if m else None


def boot_pin(b):
    # the heads' lines are numbered by hub port, not by head: head0 is on
    # port 3, HEAD_MCU2_BOOT (systemUpgrade.sh upgrade_head_mcu)
    return 'MAIN_MCU_BOOT' if b == 'main' else 'HEAD_MCU%d_BOOT' % (PORT[b] - 1)


class State:
    def __enter__(self):
        os.makedirs(D, exist_ok=True)
        self.lock = open(os.path.join(D, '.lock'), 'w')
        fcntl.flock(self.lock, fcntl.LOCK_EX)
        self.path = os.path.join(D, 'state.json')
        for b in BOARDS:
            if not os.path.exists(flash(b)):
                shutil.copy(os.path.join(STOCK, 'at32f403a.bin' if b == 'main'
                                         else 'at32f415.bin'), flash(b))
        try:
            with open(self.path) as f:
                self.s = json.load(f)
        except (OSError, ValueError):
            self.s = {'pins': {p: 1 for p in PINS}, 'next': 6,
                      'mode': {b: 'run' for b in BOARDS},
                      'dev': {b: i + 1 for i, b in enumerate(BOARDS)}}
        return self

    def __exit__(self, *_):
        with open(self.path + '.tmp', 'w') as f:
            json.dump(self.s, f)
        os.replace(self.path + '.tmp', self.path)
        self.lock.close()

    def enumerate(self, b, mode):
        self.s['mode'][b] = mode
        if mode != 'off':
            self.s['dev'][b] = self.s['next']
            self.s['next'] += 1

    def log(self, text):
        with open(os.path.join(D, 'log'), 'a') as f:
            f.write(text + '\n')

    def devices(self):
        """(bus, dev, port, id, product string) of the boards on the bus"""
        out = []
        for b in BOARDS:
            mode = self.s['mode'][b]
            bus, port = (3, 4) if b == 'main' else (1, PORT[b])
            if mode == 'dfu':
                out.append((bus, self.s['dev'][b], port, DFU, 'AT32 Bootloader DFU', b))
            elif mode == 'run' and product(b):
                out.append((bus, self.s['dev'][b], port,
                            '1d50:606f' if b == 'main' else '1d50:614e', product(b), b))
        return out


def lava_io(argv):
    with State() as st:
        pins = st.s['pins']
        if argv[:1] == ['show']:
            for p in PINS:
                print('%-25s %d' % (p, pins[p]))
            return 0
        if argv[:1] == ['get'] and len(argv) == 2 and argv[1] in pins:
            print(pins[argv[1]])
            return 0
        if argv[:1] != ['set'] or len(argv) < 2:
            return 250
        old = dict(pins)
        for a in argv[1:]:
            p, _, v = a.partition('=')
            if p not in pins or v not in ('0', '1'):
                return 250
            pins[p] = int(v)
            print('%s set successfully.' % p)
        for b in BOARDS:
            p = 'MAIN_MCU_POWER' if b == 'main' else 'HEAD_MCU_POWER'
            if old[p] and not pins[p]:
                st.enumerate(b, 'off')
            elif pins[p] and not old[p]:
                mode = 'run' if pins[boot_pin(b)] else 'dfu'
                st.enumerate(b, mode)
                st.log('%s: power on, %s' % (b, mode))
        return 0


def lsusb(argv):
    with State() as st:
        devs = st.devices()
    if '-t' in argv:
        print('/:  Bus 001.Port 001: Dev 001, Class=root_hub, Driver=xhci-hcd/1p, 480M')
        print('    |__ Port 001: Dev 002, If 0, Class=Hub, Driver=hub/4p, 480M')
        for bus, dev, port, i, _p, b in sorted(devs, key=lambda d: d[2]):
            if bus != 1:
                continue
            if i == DFU:
                print('        |__ Port %03d: Dev %03d, If 0, Class=Application Specific Interface, Driver=[none], 12M' % (port, dev))
                continue
            print('        |__ Port %03d: Dev %03d, If 0, Class=Communications, Driver=cdc_acm, 12M' % (port, dev))
            print('        |__ Port %03d: Dev %03d, If 1, Class=CDC Data, Driver=cdc_acm, 12M' % (port, dev))
        return 0
    if '-d' in argv:
        want = argv[argv.index('-d') + 1]
        devs = [d for d in devs if d[3] == want]
    if '-s' in argv:
        bus, _, dev = argv[argv.index('-s') + 1].partition(':')
        devs = [d for d in devs if d[0] == int(bus) and d[1] == int(dev)]
    for bus, dev, _port, i, p, _b in devs:
        print('Bus %03d Device %03d: ID %s %s' % (bus, dev, i, p))
        if '-v' in argv:
            print('  iManufacturer           1 Klipper\n  iProduct                2 %s' % p)
    return 0 if devs else 1


def dfu_util(argv):
    try:
        ident = argv[argv.index('-d') + 1].lstrip(',')
        addr = argv[argv.index('-s') + 1]
        name = argv[argv.index('-D') + 1]
        with open(name, 'rb') as f:
            img = f.read()
    except (ValueError, IndexError, OSError) as e:
        print('dfu-util: %s' % e, file=sys.stderr)
        return 74
    with State() as st:
        devs = [d for d in st.devices() if d[3] == DFU and ident == DFU]
        if len(devs) != 1:
            print('dfu-util: %s DFU capable USB device available'
                  % ('No' if not devs else 'More than one'), file=sys.stderr)
            return 74
        b = devs[0][5]
        base, _, opt = addr.partition(':')
        if int(base, 0) != 0x08000000 or len(img) > FLASH[b]:
            print('dfu-util: address or size outside the flash', file=sys.stderr)
            return 74
        with open(flash(b) + '.tmp', 'wb') as f:
            f.write(img)
        os.replace(flash(b) + '.tmp', flash(b))
        if 'leave' in opt:
            st.enumerate(b, 'run')
        st.log('%s: flashed %d bytes, runs %s' % (b, len(img), product(b)))
    print('File downloaded successfully')
    return 0


if __name__ == '__main__':
    sys.exit({'lava_io': lava_io, 'lsusb': lsusb, 'dfu-util': dfu_util}[
        os.path.basename(sys.argv[0])](sys.argv[1:]))
