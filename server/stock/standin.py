#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-2.0-or-later
"""The stock host's stand-in board: QEMU's virt board started the way the
T1's boot loader would start it, one QEMU run per boot of the printer.

The T1's RV1109 has no QEMU model, and its boot scripts can't run in a real
U-Boot on virt (they use the RV1109's RAM addresses, device space on virt).
So this program plays the boot loader between runs, on the eMMC image:

  - Rockchip's U-Boot (FLSun's, or Kiln OS's built from it): a reboot mode
    of "recovery" (`reboot recovery`, kept in a RAM register the guest
    kernel writes, read back after the reset) or a misc partition saying
    boot-recovery starts the recovery partition's FIT; otherwise the boot
    partition's FIT. The kernel's device tree comes from the FIT's
    Rockchip resource image, picked by the board id (HWID_ADC), as there.
  - Kiln OS's U-Boot (its boot.scr marker in the uboot partition) first
    runs boot.scr from partition 4, with an interpreter for the U-Boot
    commands the T1's scripts use: the rootfs slots, their tries, the RAM
    tool, and each slot's own kiln-boot.scr. Rockchip's script format
    rule holds (the length list ends with 0xffffffff, else nothing runs),
    and so does its shell's (a single quote outside a comment is a syntax
    error that skips the rest).

Every kernel the T1 would start is replaced by the virt kernel (KERNEL):
the command line, the ramdisk and the root filesystem are the image's own,
and the board's device tree shows the model and compatible of the tree the
T1 would have started with.

The board: the eMMC on PCI SDHCI (mmcblk0, type MMC, as on the T1), a
480x272 framebuffer, a multitouch panel (event1), a USB host with the
mainboard's serial adapter (named like the T1's CH340) and USB sticks
(usb.sh), Ethernet, a watchdog (i6300esb: /dev/watchdog), the reboot mode
register, and the emulated mainboard (kiln-flsun-t1) on TCP.

Not modelled: FLSun's loader and U-Boot themselves, the SoC watchdog that
Kiln's kiln-boot.scr arms before the kernel (logged; /dev/watchdog guards
from user space on), the backlight, Wi-Fi, the camera.
"""
import json
import gzip
import os
import re
import shlex
import shutil
import signal
import socket
import struct
import subprocess
import sys
import tempfile
import time

import libfdt

D = os.environ.get("STOCK_DIR") or sys.exit("standin.py: set STOCK_DIR")
os.chdir(D)
QEMU = os.environ.get("QEMU", os.path.expanduser("~/workspace/qemu-kiln/build-host/qemu-system-arm"))
MCU_QEMU = os.environ.get("MCU_QEMU", os.path.expanduser("~/workspace/qemu-kiln/build/qemu-system-arm"))
KERNEL = os.environ.get("KERNEL", os.path.join(D, "zImage"))
MCU_PORT = int(os.environ.get("MCU_PORT", "7390"))
HWID_ADC = int(os.environ.get("HWID_ADC", "1022"))  # T1 Pro (SARADC ch4)
DISK = os.path.join(D, "run.img")
RAM_MB = 768
# the reboot mode register: one word of RAM kept out of Linux's use
MODE_ADDR = 0x6FFFF000
BOOT_NORMAL, BOOT_LOADER, BOOT_RECOVERY = 0x5242C300, 0x5242C301, 0x5242C303
BOOT_FASTBOOT = 0x5242C309
# Rockchip U-Boot's addresses on the RV1126 (scripts use them as given)
UBOOT_ENV = {
    "devtype": "mmc", "devnum": "0",
    "kernel_addr_c": "0x02008000", "kernel_addr_r": "0x02008000",
    "ramdisk_addr_r": "0x0a200000", "fdt_addr_r": "0x08300000",
}
KILN_UBOOT_MARK = b"load ${devtype} ${devnum}:4 0x0a000000 boot.scr"
# the boot ROM's loader at sector 64: Rockchip's idblock (RC4-scrambled) or RKNS
LOADER_MAGIC = (b"\x3b\x8c\xdc\xfc", b"RKNS")
VIRT_ARGS = "console=ttyAMA0 video=Virtual-1:480x272 fbcon=map:9 net.ifnames=0"


def log(msg):
    print("standin: " + msg, flush=True)


class BootFailed(Exception):
    pass


# ---------------------------------------------------------------- the disk

class Disk:
    """A disk image (raw): the eMMC or the microSD card, and its GPT. A card
    may have none (blank)."""

    def __init__(self, path, what="the eMMC"):
        self.f = open(path, "r+b")
        self.size = os.fstat(self.f.fileno()).st_size
        self.parts = {}
        hdr = self.read(512, 92)
        if hdr[:8] != b"EFI PART":
            if what == "the eMMC":
                raise BootFailed("the eMMC has no GPT")
            return
        lba, n, esz = struct.unpack_from("<QII", hdr, 72)
        ents = self.read(lba * 512, n * esz)
        for i in range(n):
            e = ents[i * esz:(i + 1) * esz]
            if e[:16] == bytes(16):
                continue
            g = e[16:32]
            uuid = "%08x-%04x-%04x-%s-%s" % (
                struct.unpack_from("<I", g)[0], struct.unpack_from("<H", g, 4)[0],
                struct.unpack_from("<H", g, 6)[0], g[8:10].hex(), g[10:16].hex())
            first, last = struct.unpack_from("<QQ", e, 32)
            name = e[56:128].decode("utf-16-le").rstrip("\0")
            self.parts[i + 1] = {"start": first * 512, "size": (last - first + 1) * 512,
                                 "uuid": uuid, "name": name}

    def read(self, off, n):
        self.f.seek(off)
        return self.f.read(n)

    def write(self, off, data):
        self.f.seek(off)
        self.f.write(data)
        self.f.flush()

    def by_name(self, name):
        for n, p in self.parts.items():
            if p["name"] == name:
                return n
        return None

    def part(self, n):
        if n not in self.parts:
            raise BootFailed("no partition %d" % n)
        return self.parts[n]

    def close(self):
        self.f.close()

    # files, for U-Boot's load and test -e
    def fs_type(self, n):
        p = self.part(n)
        boot = self.read(p["start"], 512)
        if boot[510:512] == b"\x55\xaa" and (b"FAT" in boot[54:62] or b"FAT32" in boot[82:90]):
            return "fat"
        if self.read(p["start"] + 1024 + 56, 2) == b"\x53\xef":
            return "ext4"
        return None

    def file(self, n, path):
        """The file's bytes, or None."""
        p = self.part(n)
        t = self.fs_type(n)
        with tempfile.TemporaryDirectory() as tmp:
            out = os.path.join(tmp, "f")
            if t == "fat":
                r = subprocess.run(["mcopy", "-n", "-i", "%s@@%d" % (DISK, p["start"]),
                                    "::" + path, out], capture_output=True)
            elif t == "ext4":
                r = subprocess.run(["debugfs", "-R", "dump %s %s" % (path, out),
                                    "%s?offset=%d" % (DISK, p["start"])], capture_output=True)
            else:
                return None
            if r.returncode != 0 or not os.path.exists(out):
                return None
            with open(out, "rb") as f:
                data = f.read()
            if t == "ext4" and not data and b"File not found" in r.stderr:
                return None
            return data


# ------------------------------------------------------- Rockchip images

def fit_images(blob):
    """A FIT's images: {name: (props, data)}; external data as Rockchip
    writes it (data-position from the FIT's start, or data-offset after
    the FIT)."""
    tot = struct.unpack_from(">I", blob, 4)[0]
    fit = libfdt.Fdt(bytearray(blob[:tot]))
    out = {}
    node = fit.first_subnode(fit.path_offset("/images"), libfdt.QUIET_NOTFOUND)
    while node >= 0:
        props = {}
        p = fit.first_property_offset(node, libfdt.QUIET_NOTFOUND)
        while p >= 0:
            pr = fit.get_property_by_offset(p)
            props[pr.name] = bytes(pr)
            p = fit.next_property_offset(p, libfdt.QUIET_NOTFOUND)

        def num(k):
            return struct.unpack(">I", props[k])[0]
        if "data" in props:
            data = props["data"]
        elif "data-position" in props:
            data = blob[num("data-position"):num("data-position") + num("data-size")]
        elif "data-offset" in props:
            base = (tot + 3) & ~3
            data = blob[base + num("data-offset"):base + num("data-offset") + num("data-size")]
        else:
            data = b""
        out[fit.get_name(node)] = (props, data)
        node = fit.next_subnode(node, libfdt.QUIET_NOTFOUND)
    return out


def resource_files(blob):
    """A Rockchip resource image's files: {name: bytes}."""
    if blob[:4] != b"RSCE":
        return {}
    tbl_off, ent_size = blob[9], blob[10]
    n = struct.unpack_from("<I", blob, 11)[0]
    files = {}
    for i in range(n):
        e = (tbl_off + i * ent_size) * 512
        if blob[e:e + 4] != b"ENTR":
            break
        name = blob[e + 4:e + 260].split(b"\0")[0].decode(errors="replace")
        off, size = struct.unpack_from("<II", blob, e + 260)
        files[name] = blob[off * 512:off * 512 + size]
    return files


def pick_dtb(files):
    """The kernel's device tree from a resource image, as Rockchip's U-Boot
    picks it: the board id's (#_saradc_chN=VALUE nearest HWID_ADC), else
    rk-kernel.dtb."""
    best = None
    for name in files:
        m = re.search(r"#_saradc_ch\d+=(\d+)\.dtb$", name)
        if m:
            d = abs(int(m.group(1)) - HWID_ADC)
            if best is None or d < best[0]:
                best = (d, name)
    if best and best[0] <= 50:
        return best[1], files[best[1]]
    if "rk-kernel.dtb" in files:
        return "rk-kernel.dtb", files["rk-kernel.dtb"]
    return None, None


def bootargs_of(dtb):
    try:
        f = libfdt.Fdt(bytearray(dtb))
        return f.getprop(f.path_offset("/chosen"), "bootargs").as_str()
    except libfdt.FdtException:
        return ""


def identity_of(f):
    """A device tree's model and compatible: the board shows the ones of
    the tree the T1 would have started with (installers check them)."""
    out = {}
    for prop in ("model", "compatible"):
        try:
            out[prop] = bytes(f.getprop(0, prop))
        except libfdt.FdtException:
            pass
    return out


# ------------------------------------------------------------ boot specs

class Boot:
    """What the next QEMU run starts: the virt kernel with this command
    line and ramdisk."""

    def __init__(self, what, bootargs, mode="normal", initrd=None, wdt=False, identity=None):
        self.what, self.mode, self.initrd, self.wdt = what, mode, initrd, wdt
        self.bootargs, self.identity = bootargs, identity or {}

    def cmdline(self):
        # the RV1109's consoles mean nothing on virt: the board's own instead
        words = [w for w in shlex.split(self.bootargs)
                 if not w.startswith(("console=", "earlycon", "earlyprintk"))]
        # Rockchip's U-Boot keeps the last root= (Kiln's slots rely on it)
        roots = [i for i, w in enumerate(words) if w.startswith("root=")]
        words = [w for i, w in enumerate(words) if i not in roots[:-1]]
        words += ("storagemedia=emmc androidboot.storagemedia=emmc androidboot.mode=%s"
                  % self.mode).split()
        return " ".join(words + VIRT_ARGS.split())


def boot_fit(disk, name, mode):
    n = disk.by_name(name)
    if n is None:
        log("no %s partition" % name)
        return None
    p = disk.part(n)
    head = disk.read(p["start"], 64)
    if head[:4] != b"\xd0\x0d\xfe\xed":
        log("the %s partition (p%d) holds no FIT" % (name, n))
        return None
    blob = disk.read(p["start"], p["size"])
    imgs = fit_images(blob)
    dname, dtb = pick_dtb(resource_files(imgs.get("resource", ({}, b""))[1]))
    if dtb is None:
        dname, dtb = "the FIT's fdt", imgs.get("fdt", ({}, b""))[1]
    initrd = imgs.get("ramdisk", ({}, None))[1]
    log("%s partition (p%d): FIT %s, device tree %s%s" % (
        name, n, "+".join(sorted(imgs)), dname, ", ramdisk %d bytes" % len(initrd) if initrd else ""))
    ident = {}
    if dtb:
        try:
            ident = identity_of(libfdt.Fdt(bytearray(dtb)))
        except libfdt.FdtException:
            pass
    return Boot("the %s partition's FIT" % name, bootargs_of(dtb), mode, initrd, identity=ident)


# ------------------------------------------- the U-Boot script interpreter

class Memory:
    def __init__(self):
        self.pages = {}

    def write(self, addr, data):
        for i in range(0, len(data)):
            a = addr + i
            page = self.pages.setdefault(a >> 12, bytearray(4096))
            page[a & 0xFFF] = data[i]

    def write_fast(self, addr, data):
        i = 0
        while i < len(data):
            a = addr + i
            page = self.pages.setdefault(a >> 12, bytearray(4096))
            o = a & 0xFFF
            n = min(4096 - o, len(data) - i)
            page[o:o + n] = data[i:i + n]
            i += n

    def read(self, addr, n):
        out = bytearray()
        while len(out) < n:
            a = addr + len(out)
            page = self.pages.get(a >> 12)
            o = a & 0xFFF
            k = min(4096 - o, n - len(out))
            out += page[o:o + k] if page else bytes(k)
        return bytes(out)


class ScriptSyntax(Exception):
    pass


class Booted(Exception):
    def __init__(self, boot):
        self.boot = boot


def tokenize(text):
    """Words, separators and keywords, as Rockchip's hush reads them. A
    word is a list of (text, quoted) parts. A single quote outside a
    comment ends the script: ('error', position)."""
    toks, i, n = [], 0, len(text)
    while i < n:
        c = text[i]
        if c in " \t":
            i += 1
        elif c == "\n" or c == ";":
            toks.append(("sep", None))
            i += 1
        elif c == "#":
            while i < n and text[i] != "\n":
                i += 1
        elif text.startswith("&&", i) or text.startswith("||", i):
            toks.append(("op", text[i:i + 2]))
            i += 2
        else:
            parts, cur = [], ""
            while i < n and text[i] not in " \t\n;" and not text.startswith(("&&", "||"), i):
                c = text[i]
                if c == "'":
                    toks.append(("error", i))
                    return toks
                if c == '"':
                    if cur:
                        parts.append((cur, False))
                        cur = ""
                    j = i + 1
                    q = ""
                    while j < n and text[j] != '"':
                        if text[j] == "'":
                            toks.append(("error", j))
                            return toks
                        if text[j] == "\\" and j + 1 < n:
                            q += text[j + 1]
                            j += 2
                            continue
                        q += text[j]
                        j += 1
                    parts.append((q, True))
                    i = j + 1
                    continue
                if c == "\\" and i + 1 < n:
                    cur += text[i + 1]
                    i += 2
                    continue
                cur += c
                i += 1
            if cur:
                parts.append((cur, False))
            toks.append(("word", parts))
    return toks


class Hush:
    def __init__(self, disks, devnum, wdt_flag):
        # {U-Boot's mmc number: Disk}: 0 the eMMC, 1 the microSD card
        self.disks, self.env, self.mem = disks, dict(UBOOT_ENV), Memory()
        self.env["devnum"] = str(devnum)
        self.cur = devnum
        self.fdts = {}
        self.fdt = None
        self.wdt = wdt_flag
        self.depth = 0

    # -- parsing: statements are run as soon as they are complete
    def run_text(self, text):
        toks = tokenize(text)
        self.toks, self.pos = toks, 0
        while True:
            self.skip_seps()
            if self.pos >= len(self.toks):
                return 0
            if self.toks[self.pos][0] == "error":
                log("script: syntax error (a single quote): the rest is skipped")
                return 1
            node = self.parse_statement()
            if node is None:
                log("script: syntax error: the rest is skipped")
                return 1
            self.exec_node(node)

    def skip_seps(self):
        while self.pos < len(self.toks) and self.toks[self.pos][0] == "sep":
            self.pos += 1

    def peek_word(self):
        if self.pos < len(self.toks) and self.toks[self.pos][0] == "word":
            parts = self.toks[self.pos][1]
            if len(parts) == 1 and not parts[0][1]:
                return parts[0][0]
        return None

    def parse_list(self, stops):
        items = []
        while True:
            self.skip_seps()
            if self.pos >= len(self.toks):
                return None
            if self.toks[self.pos][0] == "error":
                return None
            if self.peek_word() in stops:
                return items
            st = self.parse_statement()
            if st is None:
                return None
            items.append(st)

    def parse_statement(self):
        """An and-or list of commands and if-blocks."""
        first = self.parse_unit()
        if first is None:
            return None
        chain = [(None, first)]
        while self.pos < len(self.toks) and self.toks[self.pos][0] == "op":
            op = self.toks[self.pos][1]
            self.pos += 1
            self.skip_seps()
            u = self.parse_unit()
            if u is None:
                return None
            chain.append((op, u))
        return ("andor", chain)

    def parse_unit(self):
        if self.pos < len(self.toks) and self.toks[self.pos][0] == "error":
            return None
        if self.peek_word() == "if":
            self.pos += 1
            branches = []
            cond = self.parse_list({"then"})
            if cond is None:
                return None
            self.pos += 1
            body = self.parse_list({"elif", "else", "fi"})
            if body is None:
                return None
            branches.append((cond, body))
            other = []
            while True:
                w = self.peek_word()
                self.pos += 1
                if w == "elif":
                    cond = self.parse_list({"then"})
                    if cond is None:
                        return None
                    self.pos += 1
                    body = self.parse_list({"elif", "else", "fi"})
                    if body is None:
                        return None
                    branches.append((cond, body))
                elif w == "else":
                    other = self.parse_list({"fi"})
                    if other is None:
                        return None
                elif w == "fi":
                    return ("if", branches, other)
                else:
                    return None
        words = []
        while self.pos < len(self.toks) and self.toks[self.pos][0] == "word":
            words.append(self.toks[self.pos][1])
            self.pos += 1
        if not words:
            return None
        return ("cmd", words)

    # -- running
    def exec_list(self, items):
        rc = 0
        for it in items:
            rc = self.exec_node(it)
        return rc

    def exec_node(self, node):
        if node[0] == "andor":
            rc = 0
            for op, u in node[1]:
                if op == "&&" and rc != 0:
                    continue
                if op == "||" and rc == 0:
                    continue
                rc = self.exec_node(u)
            return rc
        if node[0] == "if":
            for cond, body in node[1]:
                if self.exec_list(cond) == 0:
                    return self.exec_list(body)
            return self.exec_list(node[2])
        return self.command(self.expand(node[1]))

    def expand(self, words):
        out = []
        for parts in words:
            s, quoted = "", False
            for text, q in parts:
                quoted |= q
                s += re.sub(r"\$\{(\w+)\}|\$(\w+)",
                            lambda m: self.env.get(m.group(1) or m.group(2), ""), text)
            if s or quoted:
                out.append(s)
        return out

    def command(self, a):
        if not a:
            return 0
        name = a[0]
        try:
            fn = getattr(self, "c_" + name.replace(".", "_"))
        except AttributeError:
            log("script: unknown command %s" % name)
            return 1
        try:
            return fn(a[1:])
        except (Booted, BootFailed):
            raise
        except Exception as e:  # a command's failure, as U-Boot prints it
            log("script: %s: %s" % (" ".join(a), e))
            return 1

    # -- commands
    def c_echo(self, a):
        print(" ".join(a), flush=True)
        return 0

    def c_setenv(self, a):
        if len(a) == 1:
            self.env.pop(a[0], None)
        else:
            self.env[a[0]] = " ".join(a[1:])
        return 0

    def c_test(self, a):
        neg = False
        if a and a[0] == "!":
            neg, a = True, a[1:]
        if len(a) == 2 and a[0] == "-n":
            r = a[1] != ""
        elif len(a) == 2 and a[0] == "-z":
            r = a[1] == ""
        elif len(a) == 1 and a[0] in ("-n", "-z"):
            r = a[0] == "-z"  # test -n "" : false; test -z "" : true
        elif len(a) == 3 and a[1] in ("=", "=="):
            r = a[0] == a[2]
        elif len(a) == 3 and a[1] == "!=":
            r = a[0] != a[2]
        elif len(a) == 4 and a[0] == "-e":
            r = self.file(a[1], a[2], a[3]) is not None
        else:
            raise ValueError("test %s: not handled" % " ".join(a))
        return 0 if r != neg else 1

    def dev_part(self, dev, dp):
        """(Disk, partition number) of "mmc D:P"."""
        if dev != "mmc":
            raise ValueError("only mmc is there")
        d, _, p = dp.partition(":")
        disk = self.disks.get(int(d or "0", 16))
        if disk is None:
            raise ValueError("no mmc %s" % d)
        return disk, int(p or "1", 16)

    def file(self, dev, dp, path):
        try:
            disk, n = self.dev_part(dev, dp)
        except ValueError:
            return None
        return disk.file(n, path)

    def c_mmc(self, a):
        if a[0] == "dev":
            if not a[1:]:
                return 0
            n = int(a[1], 16)
            if n not in self.disks:
                return 1
            self.cur = n
            return 0
        if a[0] in ("read", "write"):
            disk = self.disks[self.cur]
            addr, blk, cnt = (int(x, 16) for x in a[1:4])
            if (blk + cnt) * 512 > disk.size:
                return 1
            if a[0] == "read":
                self.mem.write_fast(addr, disk.read(blk * 512, cnt * 512))
            else:
                disk.write(blk * 512, self.mem.read(addr, cnt * 512))
            return 0
        raise ValueError("mmc %s: not handled" % a[0])

    def mw(self, a, width):
        addr, val = int(a[0], 16), int(a[1], 16)
        cnt = int(a[2], 16) if len(a) > 2 else 1
        if addr >= 0xF0000000:
            # the SoC's registers: only the watchdog's start means something
            log("script: SoC register 0x%08x = 0x%x (not modelled)" % (addr, val))
            if addr == 0xFF68000C and val == 0x76:
                self.wdt[0] = True
            return 0
        fmt = {1: "<B", 2: "<H", 4: "<I"}[width]
        self.mem.write_fast(addr, struct.pack(fmt, val & ((1 << (8 * width)) - 1)) * cnt)
        return 0

    def c_mw_b(self, a):
        return self.mw(a, 1)

    def c_mw_w(self, a):
        return self.mw(a, 2)

    def c_mw_l(self, a):
        return self.mw(a, 4)

    c_mw = c_mw_l

    def c_env(self, a):
        if a[:2] == ["import", "-t"]:
            addr, size = int(a[2], 16), int(a[3], 16)
            text = self.mem.read(addr, size).split(b"\0")[0].decode(errors="replace")
            for line in text.splitlines():
                if "=" in line:
                    k, v = line.split("=", 1)
                    self.env[k] = v
            return 0
        if a[:2] == ["export", "-t"]:
            addr = int(a[2], 16)
            names = a[3:] or sorted(self.env)
            text = "".join("%s=%s\n" % (k, self.env[k]) for k in names if k in self.env)
            data = text.encode() + b"\0"
            self.mem.write_fast(addr, data)
            self.env["filesize"] = "%x" % len(data)
            return 0
        raise ValueError("env %s: not handled" % " ".join(a))

    def c_load(self, a):
        dev, dp, addr, path = a[0], a[1], int(a[2], 16), a[3]
        data = self.file(dev, dp, path)
        if data is None:
            log("script: load %s %s %s: not found" % (dev, dp, path))
            return 1
        self.mem.write_fast(addr, data)
        self.env["filesize"] = "%x" % len(data)
        return 0

    def c_part(self, a):
        if a[0] == "uuid":
            disk, n = self.dev_part(a[1], a[2])
            uuid = disk.part(n)["uuid"]
            if len(a) > 3:
                self.env[a[3]] = uuid
            else:
                print(uuid, flush=True)
            return 0
        raise ValueError("part %s: not handled" % a[0])

    def fdt_at(self, addr):
        if addr not in self.fdts:
            head = self.mem.read(addr, 8)
            if head[:4] != b"\xd0\x0d\xfe\xed":
                raise ValueError("no device tree at 0x%x" % addr)
            size = struct.unpack(">I", head[4:8])[0]
            self.fdts[addr] = libfdt.Fdt(bytearray(self.mem.read(addr, size)))
        return self.fdts[addr]

    def c_fdt(self, a):
        if a[0] == "addr":
            self.fdt = int(a[1], 16)
            self.fdts.pop(self.fdt, None)
            self.fdt_at(self.fdt)
            return 0
        f = self.fdt_at(self.fdt)
        if a[0] == "resize":
            extra = int(a[1], 16) if len(a) > 1 else 0x1000
            f.resize(f.totalsize() + extra)
            return 0
        if a[0] == "get" and a[1] == "value":
            var, path, prop = a[2:5]
            try:
                self.env[var] = f.getprop(f.path_offset(path), prop).as_str()
            except libfdt.FdtException:
                return 1
            return 0
        if a[0] == "set":
            path, prop = a[1], a[2]
            val = " ".join(a[3:])
            try:
                f.setprop_str(f.path_offset(path), prop, val)
            except libfdt.FdtException as e:
                if e.err == -libfdt.NOSPACE:
                    f.resize(f.totalsize() + len(val) + 64)
                    f.setprop_str(f.path_offset(path), prop, val)
                else:
                    return 1
            return 0
        raise ValueError("fdt %s: not handled" % a[0])

    def c_source(self, a):
        addr = int(a[0], 16)
        head = self.mem.read(addr, 64)
        if struct.unpack(">I", head[:4])[0] != 0x27051956:
            log("script: source: no script image at 0x%x" % addr)
            return 1
        if head[30] != 6:
            log("script: source: not a script image")
            return 1
        lens, off = [], addr + 64
        while True:
            v = struct.unpack(">I", self.mem.read(off, 4))[0]
            off += 4
            if v in (0, 0xFFFFFFFF):
                term = v
                break
            lens.append(v)
        if term == 0:
            # Rockchip's U-Boot needs 0xffffffff there (mkscript.py);
            # mainline mkimage's 0 makes it run nothing, without a word
            log("script: source: the length list ends with 0 (mainline mkimage): "
                "Rockchip's U-Boot runs nothing")
            return 0
        if not lens:
            return 0
        text = self.mem.read(off, lens[0]).split(b"\0")[0].decode(errors="replace")
        self.depth += 1
        if self.depth > 8:
            raise ValueError("source nested too deep")
        saved = (self.toks, self.pos) if hasattr(self, "toks") else None
        try:
            return self.run_text(text)
        finally:
            self.depth -= 1
            if saved:
                self.toks, self.pos = saved

    def c_bootz(self, a):
        kaddr = int(a[0], 16)
        head = self.mem.read(kaddr + 0x24, 4)
        if struct.unpack("<I", head)[0] != 0x016F2818:
            log("script: bootz: no zImage at 0x%x" % kaddr)
            return 1
        initrd = None
        if len(a) > 1 and a[1] != "-":
            r, _, size = a[1].partition(":")
            if not size:
                raise ValueError("bootz: a ramdisk without its size")
            initrd = self.mem.read(int(r, 16), int(size, 16))
        faddr = int(a[2], 16) if len(a) > 2 else self.fdt
        if faddr is None:
            raise ValueError("bootz: no device tree")
        f = self.fdt_at(faddr)
        try:
            args = f.getprop(f.path_offset("/chosen"), "bootargs").as_str()
        except libfdt.FdtException:
            args = ""
        log("script: bootz: the RV1109 zImage at 0x%x is replaced by the virt kernel" % kaddr)
        raise Booted(Boot("the script's bootz", args, "normal", initrd, self.wdt[0],
                          identity_of(f)))


def kiln_uboot(disk):
    n = disk.by_name("uboot")
    if n is None:
        return False
    p = disk.part(n)
    blob = disk.read(p["start"], min(p["size"], 8 << 20))
    if KILN_UBOOT_MARK in blob:
        return True
    # Rockchip's uboot.img: a FIT whose U-Boot is gzipped (the default
    # environment, with the marker, is inside it)
    if blob[:4] != b"\xd0\x0d\xfe\xed":
        return False
    try:
        for props, data in fit_images(blob).values():
            if props.get("os", b"").rstrip(b"\0") != b"U-Boot":
                continue
            if props.get("compression", b"").rstrip(b"\0") == b"gzip":
                data = gzip.decompress(data)
            if KILN_UBOOT_MARK in data:
                return True
    except (libfdt.FdtException, OSError, EOFError, struct.error) as e:
        log("uboot partition: can't read its FIT (%s)" % e)
    return False


def has_loader(disk):
    """The boot ROM's test: Rockchip's idblock at sector 64."""
    return disk is not None and disk.read(64 * 512, 4) in LOADER_MAGIC


def boot_loader(emmc, card, mode_word):
    """What the T1 would start now: the boot ROM tries the microSD card
    before the eMMC, and starts the first with a loader on it. That loader's
    U-Boot (FLSun's or Kiln OS's) then works on mmc 1, the card, when the
    card holds a Rockchip image (rkimg_bootdev), else on mmc 0, the eMMC."""
    disks = {0: emmc}
    if card is not None:
        disks[1] = card
    if has_loader(card):
        log("boot ROM: the microSD card has a loader: starting from the card")
        disk, devnum = card, 1
    else:
        if card is not None:
            log("boot ROM: no loader on the microSD card: starting from the eMMC")
        disk, devnum = emmc, 0
    mode = "normal"
    if mode_word == BOOT_RECOVERY:
        mode = "recovery"
        log("reboot mode: recovery")
    elif mode_word in (BOOT_LOADER, BOOT_FASTBOOT):
        log("reboot mode 0x%x (loader/fastboot): not modelled, a normal start" % mode_word)
    misc = disk.by_name("misc")
    if mode == "normal" and misc:
        bcb = disk.read(disk.part(misc)["start"] + 16 * 1024, 32)
        if bcb.startswith(b"boot-recovery"):
            mode = "recovery"
            log("misc: boot-recovery")
    # Kiln OS's U-Boot runs p4's boot.scr before anything else (its
    # bootcmd: the script, then boot_fit and boot_android, which look at the
    # reboot mode); FLSun's goes by the reboot mode
    if kiln_uboot(disk):
        log("uboot partition: Kiln OS's U-Boot (runs p4 boot.scr first)")
        wdt = [False]
        sh = Hush(disks, devnum, wdt)
        dp = "%d:4" % devnum
        try:
            if sh.c_test(["-e", "mmc", dp, "boot.scr"]) == 0 and \
                    sh.c_load(["mmc", dp, "0x0a000000", "boot.scr"]) == 0:
                sh.c_source(["0x0a000000"])
        except Booted as b:
            if b.boot.wdt:
                log("the SoC watchdog was armed before the kernel (not modelled: "
                    "/dev/watchdog guards from user space on)")
            return b.boot
    else:
        log("uboot partition: FLSun's U-Boot")
    if mode == "recovery":
        b = boot_fit(disk, "recovery", "recovery")
        if b:
            return b
        log("no recovery to start: a normal start")
    b = boot_fit(disk, "boot", "normal")
    if b:
        return b
    raise BootFailed("nothing to start")


# ------------------------------------------------------------ the boards

def make_dtb():
    """virt's own device tree plus the reboot mode register, and in /chosen
    kiln-sim,media: media.py's URL as the guest reaches it (QEMU's user
    network has the host at 10.0.2.2), where a tool in the guest asks for
    simulated data transfers with the mainboard (media.py's docstring). A
    printer has no such property."""
    base = os.path.join(D, "standin-virt.dtb")
    subprocess.run([QEMU, "-M", "virt,highmem=off,dumpdtb=" + base, "-cpu", "cortex-a7",
                    "-smp", "2", "-m", str(RAM_MB), "-display", "none"],
                   check=True, capture_output=True)
    dts = subprocess.run(["dtc", "-q", "-I", "dtb", "-O", "dts", base],
                         check=True, capture_output=True, text=True).stdout
    media = "http://10.0.2.2:%d" % int(os.environ.get("KS_STOCK_MEDIA", "7381"))
    add = """
/ {
	chosen {
		kiln-sim,media = "%(media)s";
	};
	reserved-memory {
		#address-cells = <2>;
		#size-cells = <2>;
		ranges;
		reboot-mode-register@%(a)x {
			reg = <0x0 0x%(a)x 0x0 0x1000>;
			no-map;
		};
	};
	syscon@%(a)x {
		compatible = "syscon", "simple-mfd";
		reg = <0x0 0x%(a)x 0x0 0x1000>;
		reboot-mode {
			compatible = "syscon-reboot-mode";
			offset = <0x0>;
			mode-normal = <0x%(n)x>;
			mode-loader = <0x%(l)x>;
			mode-bootloader = <0x%(l)x>;
			mode-recovery = <0x%(r)x>;
			mode-fastboot = <0x%(f)x>;
		};
	};
};
""" % {"a": MODE_ADDR, "n": BOOT_NORMAL, "l": BOOT_LOADER, "r": BOOT_RECOVERY, "f": BOOT_FASTBOOT,
       "media": media}
    out = os.path.join(D, "standin.dtb")
    subprocess.run(["dtc", "-q", "-I", "dts", "-O", "dtb", "-o", out, "-"],
                   input=dts + add, check=True, text=True)
    return out


MCU_FLASH = "run-mcu-flash.bin"


def start_mcu():
    """The mainboard from its flash as the printer left it: the MKS boot
    loader at 0x08000000 runs first and flashes Robin_nano35.bin off the
    board's microSD card, as on the real board. mcu-flash.bin is the board
    as it came; run-mcu-flash.bin is the flash it writes (media.py's
    /mcu-reset takes it back to mcu-flash.bin)."""
    if not os.path.exists("mcu-flash.bin"):
        log("no mcu-flash.bin: no mainboard")
        return None
    if not os.path.exists(MCU_FLASH):
        shutil.copyfile("mcu-flash.bin", MCU_FLASH)
        log("mainboard flash: a fresh copy of mcu-flash.bin")
    for f in ("mcu-qmp.sock",):
        try:
            os.unlink(f)
        except OSError:
            pass
    env = dict(os.environ, KILN_VCLOCK=os.path.join(D, "mcu.vclock"),
               KILN_IDLE_WFI=os.environ.get("IDLE_WFI", "1"),
               KILN_BOOTLOADER="1", KILN_MCU_FLASH=os.path.join(D, MCU_FLASH))
    env.pop("KILN_SDCARD", None)
    machine = "kiln-flsun-t1"
    card = mcu_card_state()
    if card:
        # through a link with a plain name: -M can't take commas in a path
        link = os.path.join(D, "mcucard-in.img")
        if os.path.lexists(link):
            os.unlink(link)
        os.symlink(card["image"], link)
        machine += ",sdcard=" + link
    p = subprocess.Popen([MCU_QEMU, "-M", machine, "-icount",
                          os.environ.get("ICOUNT", "shift=0,align=off,sleep=on"),
                          "-display", "none", "-monitor", "none",
                          "-qmp", "unix:mcu-qmp.sock,server=on,wait=off",
                          "-serial", "tcp:127.0.0.1:%d,server=on,wait=off,nodelay=on" % MCU_PORT,
                          "-d", "unimp,guest_errors", "-D", "mcu-qemu.log"], env=env)
    log("mainboard started (pid %d, TCP %d%s)" % (p.pid, MCU_PORT,
                                                   ", card " + card["image"] if card else ""))
    return p


def stop_mcu(mcu):
    if mcu and mcu.poll() is None:
        mcu.terminate()
        try:
            mcu.wait(10)
        except subprocess.TimeoutExpired:
            mcu.kill()
            mcu.wait()


def mcu_card_state():
    """The microSD card in the mainboard's slot (media.py writes mcucard.json)."""
    try:
        with open(os.path.join(D, "mcucard.json")) as f:
            s = json.load(f)
        return s if os.path.exists(s["image"]) else None
    except (OSError, ValueError, KeyError):
        return None


def qemu_args(boot, dtb, initrd_path):
    a = [QEMU, "-M", "virt,highmem=off", "-cpu", "cortex-a7", "-smp", "2", "-m", str(RAM_MB),
         "-nographic", "-kernel", KERNEL, "-dtb", dtb, "-append", boot.cmdline(),
         "-drive", "file=%s,if=none,id=emmc,format=raw" % DISK,
         "-device", "sdhci-pci,addr=0x2", "-device", "emmc,drive=emmc",
         "-device", "virtio-gpu-pci,xres=480,yres=272,addr=0x3",
         "-device", "virtio-keyboard-pci,addr=0x4",
         "-device", "virtio-multitouch-pci,addr=0x5",
         "-device", "qemu-xhci,id=xhci,addr=0x6",
         "-chardev", "socket,id=mcu,host=127.0.0.1,port=%d,reconnect-ms=1000,nodelay=on" % MCU_PORT,
         # named like the T1's CH340: /dev/serial/by-id/usb-1a86_USB_Serial-if00-port0
         "-device", "usb-serial,bus=xhci.0,chardev=mcu,manufacturer=1a86,product=USB Serial,serial=",
         "-netdev", "user,id=n0,hostfwd=tcp::7380-:80,hostfwd=tcp::7322-:22,hostfwd=tcp::7325-:7125",
         "-device", "virtio-net-pci,netdev=n0,addr=0x7",
         "-device", "i6300esb,addr=0x8",
         "-action", "reboot=shutdown,shutdown=pause",
         "-monitor", "unix:monitor.sock,server,nowait",
         "-qmp", "unix:qmp.sock,server=on,wait=off",
         # media.py's /screen.png: the board's own display (QMP takes one
         # client a socket, and qmp.sock is this script's)
         "-qmp", "unix:screen-qmp.sock,server=on,wait=off"]
    if initrd_path:
        a += ["-initrd", initrd_path]
    card = card_state()
    link = os.path.join(D, "sdcard-in.img")
    if os.path.lexists(link):
        os.unlink(link)
    drive = "if=none,id=sdcard"
    if card:
        # through a link with a plain name, as the stick
        os.symlink(card["image"], link)
        drive += ",file=%s,format=raw,readonly=%s" % (link, card["ro"])
    a += ["-device", "sdhci-pci,id=sdslot,addr=0x9", "-drive", drive, "-device", "sd-card,drive=sdcard"]
    stick = stick_state()
    if stick:
        # through a link with a plain name: -drive can't take commas in a path
        link = os.path.join(D, "stick-plugged.img")
        if os.path.lexists(link):
            os.unlink(link)
        os.symlink(stick["image"], link)
        a += ["-drive", "file=%s,if=none,id=stick,format=raw,readonly=%s" % (link, stick["ro"]),
              "-device", "usb-storage,bus=xhci.0,drive=stick,id=stick,removable=on"]
    return a


def card_state():
    """The microSD card in the slot (media.py writes sdcard.json)."""
    try:
        with open(os.path.join(D, "sdcard.json")) as f:
            s = json.load(f)
        return s if os.path.exists(s["image"]) else None
    except (OSError, ValueError, KeyError):
        return None


def stick_state():
    try:
        with open(os.path.join(D, "stick.json")) as f:
            s = json.load(f)
        return s if os.path.exists(s["image"]) else None
    except (OSError, ValueError, KeyError):
        return None


class Qmp:
    def __init__(self, path, timeout=30):
        end = time.time() + timeout
        while True:
            try:
                self.s = socket.socket(socket.AF_UNIX)
                self.s.connect(path)
                break
            except OSError:
                if time.time() > end:
                    raise
                time.sleep(0.2)
        self.f = self.s.makefile("rwb")
        self.f.readline()
        self.cmd("qmp_capabilities")

    def send(self, name, **args):
        self.f.write(json.dumps({"execute": name, "arguments": args}).encode() + b"\n")
        self.f.flush()

    def cmd(self, name, **args):
        self.send(name, **args)
        while True:
            m = json.loads(self.f.readline())
            if "return" in m or "error" in m:
                return m

    def event(self):
        line = self.f.readline()
        return json.loads(line) if line else None


def run_once(boot, dtb, mcu):
    """One start of the printer: returns the reason it ended and the
    reboot mode word."""
    initrd_path = None
    if boot.initrd:
        initrd_path = os.path.join(D, "standin-initrd.img")
        with open(initrd_path, "wb") as f:
            f.write(boot.initrd)
    for s in ("qmp.sock", "screen-qmp.sock"):
        try:
            os.unlink(s)
        except OSError:
            pass
    if boot.identity:
        with open(dtb, "rb") as f:
            t = libfdt.Fdt(bytearray(f.read()))
        t.resize(t.totalsize() + 1024)
        for prop, val in boot.identity.items():
            t.setprop(0, prop, val)
        t.pack()
        dtb = os.path.join(D, "standin-boot.dtb")
        with open(dtb, "wb") as f:
            f.write(bytes(t.as_bytearray()))
    args = qemu_args(boot, dtb, initrd_path)
    log("starting %s: %s" % (boot.what, boot.cmdline()))
    q = subprocess.Popen(args)
    qmp = Qmp(os.path.join(D, "qmp.sock"))
    GUEST[:] = [qmp]
    reason = None
    while reason is None:
        if mcu and mcu.poll() is not None:
            log("the mainboard stopped")
        ev = qmp.event()
        if ev is None:
            reason = "qemu-exit"
            break
        if ev.get("event") == "SHUTDOWN":
            reason = ev["data"].get("reason", "?")
    word = 0
    if reason not in ("qemu-exit", "host-qmp-quit", "host-signal"):
        dump = os.path.join(D, "standin-mode.bin")
        qmp.cmd("pmemsave", val=MODE_ADDR, size=4, filename=dump)
        with open(dump, "rb") as f:
            word = struct.unpack("<I", f.read(4))[0]
        qmp.send("quit")
    GUEST[:] = []
    q.wait()
    return reason, word


# the running guest's QMP connection: QEMU's QMP takes one client at a
# time, so the signal handlers send their quit on it
GUEST = []


def write_pid():
    with open(os.path.join(D, "standin.pid"), "w") as f:
        f.write("%d\n" % os.getpid())


# media.py /power off: the printer's power stays off (main())
POWER_OFF = os.path.join(D, "power-off")


def main():
    if not os.path.exists(DISK):
        sys.exit("standin.py: no %s (run.sh makes it)" % DISK)
    dtb = make_dtb()
    mcu = start_mcu()
    write_pid()
    stopping = []
    power = []
    # its power left off (media.py /power): off until it is turned on
    if os.path.exists(POWER_OFF):
        power.append(0)

    def quit_guest():
        # straight on the socket: the main loop may be inside the
        # connection's buffered reader
        for qmp in GUEST:
            try:
                qmp.s.sendall(b'{"execute": "quit"}\n')
            except OSError:
                pass

    def stop(sig, frm):
        stopping.append(sig)
        quit_guest()

    def power_cycle(sig, frm):
        # SIGUSR1 (media.py's /power-cycle, /power): the printer's power
        # switch. Both boards lose power: the guest stops, the mainboard
        # restarts from its flash (its boot loader looks at its card again),
        # unless power-off is there (media.py /power off): then both stay
        # off until it is gone and the switch is turned again
        power.append(sig)
        quit_guest()
    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    signal.signal(signal.SIGUSR1, power_cycle)
    word = 0
    try:
        while not stopping:
            if power:
                del power[:]
                stop_mcu(mcu)
                if os.path.exists(POWER_OFF):
                    log("power off")
                    while os.path.exists(POWER_OFF) and not stopping:
                        time.sleep(0.5)
                    if stopping:
                        break
                    del power[:]
                    log("power on")
                else:
                    log("power cycle")
                mcu = start_mcu()
                word = 0
            disk = Disk(DISK)
            c = card_state()
            card = Disk(c["image"], "the card") if c else None
            try:
                boot = boot_loader(disk, card, word)
            finally:
                disk.close()
                if card:
                    card.close()
            reason, word = run_once(boot, dtb, mcu)
            log("the printer stopped: %s (reboot mode 0x%x)" % (reason, word))
            if power:
                continue
            if reason not in ("guest-reset", "host-qmp-system-reset", "guest-panic"):
                break
    finally:
        stop_mcu(mcu)
        try:
            os.unlink(os.path.join(D, "standin.pid"))
        except OSError:
            pass


if __name__ == "__main__":
    main()
