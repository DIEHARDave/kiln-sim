#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-2.0-or-later
"""The stock U1's eMMC and the stand-in for its boot chain.

The U1's RK3562 has no QEMU model, so its loader and U-Boot can't run. This
program does between two runs of the VM what they do on the printer, on an
eMMC image laid out like the printer's:

  uboot_a uboot_b misc boot_a boot_b system_a system_b oem userdata

(GPT, the sectors of Snapmaker's parameter.txt; userdata takes the rest).

  make   builds the image from an unpacked update.img (uboot.img, boot.img,
         rootfs.img in both slots, misc.img), with oem and userdata made
         here from directories (the sim's files go on oem).
  run    one QEMU run per boot of the printer. Before each: the A/B data in
         misc (Android's AvbABData, 2048 bytes in), as Rockchip's U-Boot
         reads it (lib/avb/rk_avb_user/rk_ab_ops_user.c, common/android_ab.c):
           - no valid data (magic, CRC): slot A priority 15, B 14, 7 tries
             each, written back;
           - a slot boots if its priority isn't 0 and it either booted
             successfully before or has tries left; of two that boot, the
             higher priority, A on a tie; with none, the slot of last_boot;
           - the slot's tries go down by one unless it is marked successful
             (Snapmaker's S99_bootcontrol marks it at every boot:
             updateEngine --misc=now).
         Then the slot's boot partition: a FIT whose images carry SHA-256
         hashes (no signature is checked on the U1: verifiedbootstate
         orange). A FIT that doesn't check doesn't boot: the board resets,
         and the tries run out. A good one starts the VM with the slot's
         system partition as root (root=PARTUUID=, android_slotsufix=).
         A reboot in the guest, or QEMU killed (the plug pulled and put
         back), is the next boot; a shutdown ends the run.
  show   prints the A/B data.
  set    writes it: set --slot b --priority 15 --tries 7 --successful 0
         (what an update does to the slot it wrote), or --init, --zero.

Snapmaker's kernel has no drivers for the virt board: its slots start on the
kernel the QEMU command names. Kiln OS's kernel has them: a slot whose FIT
says "Kiln OS" starts the kernel in that FIT, with an initramfs made from the
slot's system partition (kiln-initrd.sh). So one eMMC can hold both systems.
Everything else the guest sees of the eMMC is the image's own.

Not modelled: the loader's and U-Boot's own slots (uboot_a/b; the image
holds them), whether Snapmaker's SPL takes a try of its own, what U-Boot
does after a FIT that doesn't check (a reset here).
"""
import argparse
import hashlib
import json
import logging
import os
import signal
import socket
import struct
import subprocess
import sys
import time
import uuid
import zlib

SECTOR = 512
# name, first sector, sectors (parameter.txt's mtdparts); userdata: the rest
PARTS = [
    ('uboot_a', 0x4000, 0x2000), ('uboot_b', 0x6000, 0x2000),
    ('misc', 0x8000, 0x2000),
    ('boot_a', 0xa000, 0x10000), ('boot_b', 0x1a000, 0x10000),
    ('system_a', 0x2a000, 0x96000), ('system_b', 0xc0000, 0x96000),
    ('oem', 0x156000, 0x200000), ('userdata', 0x356000, None),
]
NS = uuid.UUID('6b696c6e-7369-6d00-8000-553100000000')   # the image's GUIDs
LINUX_DATA = uuid.UUID('0fc63daf-8483-4772-8e79-3d69d8477de4')

AB_OFFSET = 2048
AB_MAGIC = b'\0AB0'
AB_FMT = '>4sBB2s4s4sB11sI'
MAX_PRIORITY = 15
MAX_TRIES = 7


###########################################################################
# GPT
###########################################################################

def _gpt_entries(total):
    last = total - 34
    out = b''
    for name, start, n in PARTS:
        end = last if n is None else start + n - 1
        out += struct.pack('<16s16sQQQ72s', LINUX_DATA.bytes_le,
                           uuid.uuid5(NS, name).bytes_le, start, end, 0,
                           name.encode('utf-16le'))
    return out.ljust(128 * 128, b'\0')


def _gpt_header(total, entries, lba, other, entries_lba):
    def pack(crc):
        return struct.pack('<8sIIIIQQQQ16sQIII', b'EFI PART', 0x10000, 92,
                           crc, 0, lba, other, 34, total - 34,
                           uuid.uuid5(NS, 'disk').bytes_le, entries_lba,
                           128, 128, zlib.crc32(entries))
    return pack(zlib.crc32(pack(0))).ljust(SECTOR, b'\0')


def write_gpt(f, total):
    entries = _gpt_entries(total)
    mbr = bytearray(SECTOR)
    mbr[446:462] = struct.pack('<BBBBBBBBII', 0, 0, 2, 0, 0xee, 0xff, 0xff,
                               0xff, 1, min(total - 1, 0xffffffff))
    mbr[510:] = b'\x55\xaa'
    f.seek(0)
    f.write(mbr + _gpt_header(total, entries, 1, total - 1, 2) + entries)
    f.seek((total - 33) * SECTOR)
    f.write(entries + _gpt_header(total, entries, total - 1, 1, total - 33))


def read_gpt(path):
    """{name: (first sector, sectors, partition GUID)}"""
    with open(path, 'rb') as f:
        f.seek(SECTOR)
        h = f.read(SECTOR)
        if h[:8] != b'EFI PART':
            sys.exit("u1boot: %s: no GPT" % path)
        lba, n, size = struct.unpack_from('<QII', h, 72)
        f.seek(lba * SECTOR)
        raw = f.read(n * size)
    parts = {}
    for i in range(n):
        e = raw[i * size:(i + 1) * size]
        if not any(e[:16]):
            continue
        start, end = struct.unpack_from('<QQ', e, 32)
        name = e[56:128].decode('utf-16le').rstrip('\0')
        parts[name] = (start, end - start + 1, uuid.UUID(bytes_le=e[16:32]))
    return parts


###########################################################################
# make
###########################################################################

def _ext4(image, offset, sectors, label, src):
    cmd = ['mkfs.ext4', '-q', '-F', '-L', label,
           '-E', 'offset=%d' % (offset * SECTOR)]
    if src:
        cmd += ['-d', src]
    subprocess.run(cmd + [image, str(sectors * SECTOR // 1024)], check=True)


def make(a):
    total = a.size * 2048
    tmp = a.emmc + '.tmp'
    if os.path.exists(tmp):
        os.unlink(tmp)
    with open(tmp, 'wb') as f:
        f.truncate(total * SECTOR)
        write_gpt(f, total)
        for name, start, n in PARTS:
            src = {'uboot': 'uboot.img', 'boot': 'boot.img',
                   'system': 'rootfs.img', 'misc': 'misc.img'}.get(
                       name.rsplit('_', 1)[0] if name[-2:] in ('_a', '_b') else name)
            if not src:
                continue
            p = os.path.join(a.fw, src)
            if os.path.getsize(p) > n * SECTOR:
                sys.exit("u1boot: %s is larger than %s" % (src, name))
            f.seek(start * SECTOR)
            with open(p, 'rb') as s:
                while True:
                    b = s.read(1 << 20)
                    if not b:
                        break
                    f.write(b)
    parts = read_gpt(tmp)
    _ext4(tmp, parts['oem'][0], parts['oem'][1], 'oem', a.oem)
    _ext4(tmp, parts['userdata'][0], parts['userdata'][1], 'userdata', a.userdata)
    os.replace(tmp, a.emmc)
    print("made %s (%d MiB) from %s" % (a.emmc, a.size, a.fw))


###########################################################################
# The A/B data (AvbABData, libavb_ab)
###########################################################################

class AB:
    def __init__(self, emmc):
        self.emmc = emmc
        start = read_gpt(emmc)['misc'][0]
        self.pos = start * SECTOR + AB_OFFSET
        self.slots = [[0, 0, 0], [0, 0, 0]]   # priority, tries, successful
        self.last_boot = 0
        self.valid = False
        self.raw = b''
        self.read()

    def read(self):
        with open(self.emmc, 'rb') as f:
            f.seek(self.pos)
            self.raw = f.read(32)
        magic, major, _minor, _r, s0, s1, last, _r2, crc = struct.unpack(AB_FMT, self.raw)
        self.valid = (magic == AB_MAGIC and crc == zlib.crc32(self.raw[:28])
                      and major <= 1)
        if self.valid:
            self.slots = [list(s0[:3]), list(s1[:3])]
            self.last_boot = last
        return self.valid

    def init(self):
        self.slots = [[MAX_PRIORITY, MAX_TRIES, 0], [MAX_PRIORITY - 1, MAX_TRIES, 0]]
        self.last_boot = 0

    def normalize(self):
        for s in self.slots:
            if s[0] > 0:
                if s[1] == 0 and not s[2]:
                    s[:] = [0, 0, 0]
                if s[1] > 0 and s[2]:
                    s[:] = [0, 0, 0]   # illegal: tries left on a successful slot
            else:
                s[:] = [0, 0, 0]

    def write(self):
        body = struct.pack('>4sBB2s4s4sB11s', AB_MAGIC, 1, 0, b'\0\0',
                           bytes(self.slots[0]) + b'\0', bytes(self.slots[1]) + b'\0',
                           self.last_boot, b'\0' * 11)
        raw = body + struct.pack('>I', zlib.crc32(body))
        if raw == self.raw:
            return
        with open(self.emmc, 'r+b') as f:
            f.seek(self.pos)
            f.write(raw)
        self.raw = raw
        self.valid = True

    @staticmethod
    def bootable(s):
        return s[0] > 0 and (s[2] or s[1] > 0)

    def select(self):
        """the slot U-Boot starts (0, 1), and whether one was bootable"""
        a, b = self.bootable(self.slots[0]), self.bootable(self.slots[1])
        if a and b:
            return (1 if self.slots[1][0] > self.slots[0][0] else 0), True
        if a:
            return 0, True
        if b:
            return 1, True
        return (1 if self.last_boot == 1 else 0), False

    def text(self):
        if not self.valid:
            return "no valid A/B data"
        return "  ".join("%s: priority %d, tries %d, successful %d" % ("ab"[i], *s)
                         for i, s in enumerate(self.slots)) + "  last_boot %d" % self.last_boot


def show(a):
    print(AB(a.emmc).text())


def set_ab(a):
    ab = AB(a.emmc)
    if a.zero:
        with open(a.emmc, 'r+b') as f:
            f.seek(ab.pos)
            f.write(b'\0' * 32)
        print("A/B data cleared")
        return
    if a.init or not ab.valid:
        ab.init()
    if a.slot:
        s = ab.slots['ab'.index(a.slot)]
        for i, v in enumerate((a.priority, a.tries, a.successful)):
            if v is not None:
                s[i] = v
    if a.last_boot is not None:
        ab.last_boot = a.last_boot
    ab.write()
    print(ab.text())


###########################################################################
# The boot partition's FIT
###########################################################################

def _fdt(b):
    """a flattened tree as nested dicts: properties as bytes, nodes as dicts"""
    magic, total, off_struct, off_strings = struct.unpack_from('>IIII', b, 0)
    if magic != 0xd00dfeed or total > len(b):
        raise ValueError("no FIT (magic)")
    root = None
    stack = []
    p = off_struct
    while True:
        tok, = struct.unpack_from('>I', b, p)
        p += 4
        if tok == 1:
            e = b.index(b'\0', p)
            node = {}
            if stack:
                stack[-1][b[p:e].decode()] = node
            else:
                root = node
            stack.append(node)
            p = (e + 4) & ~3
        elif tok == 2:
            stack.pop()
            if not stack:
                return root
        elif tok == 3:
            n, name = struct.unpack_from('>II', b, p)
            p += 8
            e = b.index(b'\0', off_strings + name)
            stack[-1][b[off_strings + name:e].decode()] = b[p:p + n]
            p = (p + n + 3) & ~3
        elif tok == 9:
            return root
        elif tok != 4:
            raise ValueError("no FIT (structure)")


def check_fit(emmc, start, sectors):
    """None, or why U-Boot wouldn't boot this boot partition"""
    limit = sectors * SECTOR
    with open(emmc, 'rb') as f:
        f.seek(start * SECTOR)
        head = f.read(64 << 10)
        try:
            fit = _fdt(head)
            images = fit['images']
            conf = fit['configurations']
            conf = conf[conf['default'].rstrip(b'\0').decode()]
            for role in ('fdt', 'kernel'):
                name = conf[role].rstrip(b'\0').decode()
                img = images[name]
                size, = struct.unpack('>I', img['data-size'])
                pos, = struct.unpack('>I', img['data-position'])
                if pos + size > limit:
                    return "%s: data beyond the partition" % name
                h = img['hash']
                if h['algo'].rstrip(b'\0') != b'sha256':
                    return "%s: hash %r" % (name, h['algo'])
                f.seek(start * SECTOR + pos)
                if hashlib.sha256(f.read(size)).digest() != h['value']:
                    return "%s: sha256 doesn't match" % name
        except (ValueError, KeyError, struct.error) as e:
            return "bad FIT: %s" % (e,)
    return None


def kiln_slot(emmc, boot, system, out):
    """None if the boot partition isn't Kiln OS's, else (kernel, initramfs):
    the FIT's own kernel, and kiln-initrd.sh's from the slot's system"""
    with open(emmc, 'rb') as f:
        f.seek(boot[0] * SECTOR)
        fit = _fdt(f.read(64 << 10))
        if not fit.get('description', b'').startswith(b'Kiln OS'):
            return None
        conf = fit['configurations']
        conf = conf[conf['default'].rstrip(b'\0').decode()]
        img = fit['images'][conf['kernel'].rstrip(b'\0').decode()]
        f.seek(boot[0] * SECTOR + struct.unpack('>I', img['data-position'])[0])
        data = f.read(struct.unpack('>I', img['data-size'])[0])
        f.seek(system[0] * SECTOR)
        head = f.read(96)
        if head[:4] != b'hsqs':
            raise ValueError("no squashfs in the slot's system partition")
        size = (struct.unpack_from('<Q', head, 40)[0] + 4095) & ~4095
        f.seek(system[0] * SECTOR)
        root = os.path.join(out, 'slot-system.img')
        with open(root, 'wb') as o:
            o.write(f.read(size))
    kernel = os.path.join(out, 'slot-kernel')
    if img['compression'].rstrip(b'\0') == b'lz4':
        data = subprocess.run(['lz4', '-dc'], input=data, stdout=subprocess.PIPE,
                              check=True).stdout
    with open(kernel, 'wb') as o:
        o.write(data)
    initrd = os.path.join(out, 'kiln-initrd.gz')
    here = os.path.dirname(os.path.abspath(__file__))
    subprocess.run([os.path.join(here, 'kiln-initrd.sh'), root, initrd], check=True)
    os.unlink(root)
    return kernel, initrd


###########################################################################
# run
###########################################################################

class Machine:
    def __init__(self, a, qemu):
        self.a = a
        self.qemu = qemu
        self.proc = None
        self.stop = False

    def _qmp_reason(self, sock_path):
        """follow QMP until QEMU is gone: 'reset', 'shutdown' or 'killed'"""
        s = None
        for _ in range(100):
            try:
                s = socket.socket(socket.AF_UNIX)
                s.connect(sock_path)
                break
            except OSError:
                s.close()
                s = None
                if self.proc.poll() is not None:
                    return 'killed'
                time.sleep(0.1)
        if s is None:
            return 'killed'
        f = s.makefile('rwb', buffering=0)
        f.readline()
        f.write(b'{"execute":"qmp_capabilities"}\n')
        reason = 'killed'
        while True:
            line = f.readline()
            if not line:
                break
            try:
                m = json.loads(line)
            except ValueError:
                continue
            if m.get('event') == 'SHUTDOWN':
                r = m.get('data', {}).get('reason', '')
                reason = 'reset' if 'reset' in r or 'panic' in r else 'shutdown'
            elif m.get('event') == 'RESET' and reason == 'killed':
                reason = 'reset'
        s.close()
        return reason

    def boot(self, slot, parts, n=1):
        suffix = '_' + 'ab'[slot]
        append = "%s root=PARTUUID=%s android_slotsufix=%s" % (
            self.a.append, parts['system' + suffix][2], suffix)
        out = os.path.dirname(os.path.abspath(self.a.emmc))
        qemu = list(self.qemu)
        kiln = kiln_slot(self.a.emmc, parts['boot' + suffix], parts['system' + suffix], out)
        if kiln:
            logging.info("slot %s is Kiln OS: its own kernel", suffix[1])
            qemu[qemu.index('-kernel') + 1] = kiln[0]
            qemu += ['-initrd', kiln[1]]
            # the RFID readers' stand-ins (py-spidev, gpiod), the sim's on oem
            append += ' PYTHONPATH=/oem/sim/py'
            append += (' rdinit=/sim/ld.so -- --library-path /sim/lib'
                       ' /sim/busybox sh /sim/init')
        # what the last run left to do on the host (run-klippy.sh): the boards
        # on what an updater flashed, the sim's files after a cleared overlay
        hook = os.environ.get('U1S_ON_BOOT')
        if hook and n > 1:
            subprocess.run(hook, shell=True, stdin=subprocess.DEVNULL,
                           env=dict(os.environ, U1S_NEXT='kiln' if kiln else 'snapmaker'))
        qmp = os.path.join(out, 'boot-qmp.sock')
        if os.path.exists(qmp):
            os.unlink(qmp)
        cmd = qemu + ['-append', append, '-no-reboot',
                           '-qmp', 'unix:%s,server=on,wait=off' % qmp,
                           '-drive', 'if=none,file=%s,format=raw,id=emmc' % self.a.emmc]
        # an MMC disk, /dev/mmcblk0 as on the printer (Snapmaker's
        # updateEngine wants it); run.sh's default kernel has no PCI: vda there
        cmd += (['-device', 'virtio-blk-device,drive=emmc'] if self.a.virtio else
                ['-device', 'sdhci-pci', '-device', 'emmc,drive=emmc'])
        self.proc = subprocess.Popen(cmd)
        reason = self._qmp_reason(qmp)
        self.proc.wait()
        self.proc = None
        return reason

    def run(self):
        n = 0
        while not self.stop:
            n += 1
            parts = read_gpt(self.a.emmc)
            ab = AB(self.a.emmc)
            if not ab.valid:
                logging.info("boot %d: no valid A/B data in misc: new (a 15, b 14, 7 tries each)", n)
                ab.init()
                ab.write()
            ab.normalize()
            slot, ok = ab.select()
            if not ok:
                logging.info("boot %d: no bootable slot: last_boot's, %s", n, 'ab'[slot])
            s = ab.slots[slot]
            if not s[2] and s[1] > 0:
                s[1] -= 1
            ab.write()
            logging.info("boot %d: slot %s (%s)", n, 'ab'[slot], ab.text())
            name = 'boot_' + 'ab'[slot]
            why = check_fit(self.a.emmc, parts[name][0], parts[name][1])
            if why:
                logging.info("boot %d: %s doesn't boot (%s): reset", n, name, why)
                time.sleep(self.a.reset_delay)
                continue
            reason = self.boot(slot, parts, n)
            if self.stop:
                break
            if reason == 'shutdown':
                logging.info("boot %d: shut down", n)
                break
            logging.info("boot %d: %s", n, "reboot" if reason == 'reset'
                         else "the VM was killed (a power cycle)")
            if self.a.max_boots and n >= self.a.max_boots:
                logging.info("stopping after %d boots", n)
                break


def run(a, qemu):
    if not qemu:
        sys.exit("u1boot: run needs the QEMU command after --")
    logging.basicConfig(level=logging.INFO, format='%(asctime)s u1boot: %(message)s')
    m = Machine(a, qemu)

    def term(*_):
        m.stop = True
        if m.proc:
            m.proc.terminate()
    signal.signal(signal.SIGTERM, term)
    signal.signal(signal.SIGINT, term)
    m.run()


def main():
    argv = sys.argv[1:]
    qemu = []
    if '--' in argv:
        i = argv.index('--')
        argv, qemu = argv[:i], argv[i + 1:]
    ap = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    sub = ap.add_subparsers(dest='cmd', required=True)
    p = sub.add_parser('make')
    p.add_argument('fw', help="unpacked update.img (uboot.img, boot.img, rootfs.img, misc.img)")
    p.add_argument('emmc')
    p.add_argument('--size', type=int, default=4096, help="MiB, a power of two (the U1's is 29 GiB)")
    p.add_argument('--oem', help="directory for the oem partition")
    p.add_argument('--userdata', help="directory for the userdata partition")
    p = sub.add_parser('run')
    p.add_argument('emmc')
    p.add_argument('--append', default='', help="kernel command line (root and slot are added)")
    p.add_argument('--virtio', action='store_true', help="a virtio disk (vda), not an eMMC")
    p.add_argument('--reset-delay', type=float, default=1.0)
    p.add_argument('--max-boots', type=int, default=0)
    p = sub.add_parser('show')
    p.add_argument('emmc')
    p = sub.add_parser('set')
    p.add_argument('emmc')
    p.add_argument('--slot', choices=['a', 'b'])
    p.add_argument('--priority', type=int)
    p.add_argument('--tries', type=int)
    p.add_argument('--successful', type=int)
    p.add_argument('--last-boot', type=int)
    p.add_argument('--init', action='store_true')
    p.add_argument('--zero', action='store_true')
    a = ap.parse_args(argv)
    if a.cmd == 'make':
        make(a)
    elif a.cmd == 'run':
        run(a, qemu)
    elif a.cmd == 'show':
        show(a)
    else:
        set_ab(a)


if __name__ == '__main__':
    main()
