#!/usr/bin/env python3
"""The stock host's removable media, for the sim's Storage card.

A small HTTP service next to standin.py (the page reaches it through the dev
server's /stock-media/ proxy). It keeps two libraries of disk images in
STOCK_DIR/media/: USB sticks (sticks/: MBR + one FAT32 partition, as usb.sh
make makes them), microSD cards (cards/: whatever was written to the card)
and the mainboard's microSD cards (mcucards/: FAT32 as sticks; the MKS boot
loader flashes Robin_nano35.bin off one when the board is powered on).
It makes them by type, adds files to a stick (uploaded from the page, or
taken from a build tree), puts one of each into the running host board or
takes it out, and resets one to the clean state it was made in. Media that
is in the board is never written here: the guest may have it mounted.

KIND is "sticks", "cards" or "mcucards":

  GET    /media                          both libraries, what is in the board, the
                                         builds, each kind's types and sizes
  POST   /KIND                           {"name": N, "type": T, "size_mb": S}: a new one
  DELETE /KIND/N                         remove it from the library
  POST   /KIND/N/reset                   back to its clean state: what was written to it
                                         since (by the printer, an installer, the page)
                                         is gone
  POST   /KIND/N/clean                   as it is now becomes its clean state
  PUT    /FAT/N/files/F                  the request body becomes file F on N
  POST   /FAT/N/files/F?build=B          copy build B onto N as F
  DELETE /FAT/N/files/F                  remove file or folder F from N
                                         (FAT: sticks or mcucards)
  POST   /insert                         {"kind": K, "name": N, "ro": false}: put it in
  POST   /eject                          {"kind": K}: take it out
  POST   /power-cycle                    the printer's power switch, off and on:
                                         standin.py (SIGUSR1) stops the host board and
                                         starts the mainboard again from its flash
  GET    /screen.png                     the board's own display as it is now (QEMU's
                                         framebuffer: boot, FLSun's screen, the Kiln
                                         installer, recovery), whatever runs on it;
                                         503 while the board is off or starting
  POST   /power                          {"on": false}: the printer's power off (both
                                         boards stop, and stay off); {"on": true}: on
                                         again (standin.py boots it as at power on)
  POST   /mcu-reset                      the mainboard's flash back to mcu-flash.bin
                                         (as the board came), then a power cycle
  POST   /transfers                      {"mode": "emulated" | "simulated"}: how the
                                         mainboard's data transfers go (below)

Every call answers with what GET /media gives.

The mainboard's data transfers. Emulated (the default, and the exact test):
tools in the guest read the mainboard's flash over its serial link and put
files on its card through the card's pins, as on the printer; a whole flash
read takes about 25 minutes, a card file several. Simulated: a tool in the
guest may ask the simulator to do the transfer instead, in seconds, and test
only what happens around it. The guest finds the calls below at the URL in
its device tree's /chosen/kiln-sim,media (standin.py puts it there; a
printer has no such property). They answer 409 while transfers are emulated.
What they leave is what the real transfer leaves: the card in SPI mode (the
boot loader only sees it after a power cycle) and, after /mainboard/reset,
the board started again.

  GET    /mainboard/transfers            {"mode": ...}: answers in either mode
  GET    /mainboard/memory?addr=A&len=L  L bytes of the mainboard's memory at A, from
                                         the running board (its flash, the chip ID and
                                         the option bytes only)
  GET    /mainboard/card                 {"files": [{name, size, modified}]}: the
                                         root of the card in the mainboard's slot
  GET    /mainboard/card/F               file F off that card
  PUT    /mainboard/card/F               the request body becomes file F on it
  DELETE /mainboard/card/F               remove file F from it
  POST   /mainboard/reset                the board resets (as Klipper's reset command
                                         does: the boot loader runs, then the firmware)

Types (TYPES): sticks are empty, or the Kiln OS USB installer's two:
T1update.zip alone (a backup of the whole eMMC and the settings to the stick:
16 GB) or with KILN-NO-BACKUP.txt (the settings only: 4 GB). Cards are blank,
or Kiln OS's first-boot card: flsunt1-sdcard.img.xz written to it as a
computer writes it (Kiln fits the partition table to the card when it first
starts). Made from the build there is now. A clean state is a sparse copy
(KIND/.clean/), the type and build in KIND/.meta/.

Builds: KS_STOCK_BUILDS (colon-separated paths; default the kiln-os-t1 tree's
T1update.zip and flsunt1-sdcard.img.xz) when they exist, plus
KILN-NO-BACKUP.txt (empty: the Kiln OS USB installer then makes no backup).

Mainboard builds: klipper.bin (KS_MCU_KLIPPER: a mainline Klipper build
for the board, linked at 0x08007000) and stock-mcu.bin (the app cut out of
mcu-flash.bin at 0x08007000, the board's own firmware). Copied onto a
mainboard card as Robin_nano*.bin, a build goes on scrambled as the MKS
boot loader takes it (scripts/update_mks_robin.py); an uploaded file goes on
as it is. GET /media's
"mainboard" says what its flash holds now.

The stick goes in through usb.sh (QEMU's monitor; stick.json keeps it in
over restarts), the card through the monitor's change/eject on the board's
SD slot (sdcard.json), the mainboard's card through the mainboard's QMP
(qom-set /machine sdcard; mcucard.json). All through links with plain names
(stick-plugged.img, sdcard-in.img, mcucard-in.img): QEMU's option lines can't take spaces or
commas in a path.

Names: letters, digits, '.', '_', '-' and spaces, at most 64; no path parts.
Listens on 127.0.0.1:KS_STOCK_MEDIA (7381). Needs mtools, sfdisk and xz.

This file may be distributed under the terms of the GNU GPLv3 license.
"""

import json
import os
import re
import shutil
import signal
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
import zlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

D = os.environ.get("STOCK_DIR") or sys.exit("set STOCK_DIR")
HERE = os.path.dirname(os.path.realpath(__file__))
USB_SH = os.path.join(HERE, "usb.sh")
MEDIA = os.path.join(D, "media")
TMP = os.path.join(MEDIA, "tmp")
PORT = int(os.environ.get("KS_STOCK_MEDIA", "7381"))
OUT = "/data/dev/kiln-os-t1/buildroot/output-flsunt1-image/out/"
DEFAULT_BUILDS = OUT + "T1update.zip:" + OUT + "flsunt1-sdcard.img.xz"
BUILDS = [p for p in os.environ.get("KS_STOCK_BUILDS", DEFAULT_BUILDS).split(":") if p]
EMPTY_BUILDS = ("KILN-NO-BACKUP.txt",)
MCU_KLIPPER = os.environ.get("KS_MCU_KLIPPER", os.path.expanduser("~/workspace/t1-fw/deltakit-klipper.bin"))
MCU_APP = 0x7000  # the MKS boot loader's app starts at 0x08007000
FAT = ("sticks", "mcucards")
NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._ -]{0,63}$")
PART = "@@1M"  # usb.sh make: the FAT32 partition starts at 1 MiB
# the boot ROM's loader at sector 64: Rockchip's idblock (RC4-scrambled) or RKNS
LOADER_MAGIC = (b"\x3b\x8c\xdc\xfc", b"RKNS")
# one change at a time: mtools on an image, the monitor
LOCK = threading.Lock()
# the mainboard's data transfers: emulated (the default) or simulated
TRANSFERS = "mcu-transfers.json"
TRANSFER_MODES = ("emulated", "simulated")
# what /mainboard/memory reads: the flash, and the chip ID (flash size and
# unique ID at 0x1FFFF7E0) up to the option bytes' end
MCU_MEMORY = ((0x08000000, 0x80000), (0x1FFFF7E0, 0x30))
# the largest file the guest puts on the mainboard's card (the flash is 512 KB)
MCU_FILE_MAX = 16 << 20

# a stick type's files: (name on the stick, the build's name; None: an empty
# file); a card type's image: the build written to it
TYPES = {
    "sticks": [
        {"id": "empty", "label": "Empty", "size_mb": 4096, "files": [],
         "note": "An empty FAT32 stick (MBR, one partition), as a computer formats one"},
        {"id": "kiln-full", "label": "Kiln OS install, full backup", "size_mb": 16384,
         "files": [("T1update.zip", "T1update.zip")],
         "note": "T1update.zip: the installer backs up the whole eMMC and the settings to the "
                 "stick (about an hour on a T1), then installs Kiln OS"},
        {"id": "kiln-settings", "label": "Kiln OS install, settings backup only", "size_mb": 4096,
         "files": [("T1update.zip", "T1update.zip"), ("KILN-NO-BACKUP.txt", None)],
         "note": "T1update.zip and KILN-NO-BACKUP.txt: the installer saves only the settings "
                 "and files (printer.cfg, Moonraker's database, G-code, add-ons, Wi-Fi), "
                 "then installs Kiln OS"},
    ],
    "cards": [
        {"id": "blank", "label": "Blank", "size_mb": 16384, "image": None,
         "note": "A card with nothing on it: the T1's boot ROM finds no loader on it and "
                 "starts from the eMMC"},
        {"id": "kiln-first-boot", "label": "Kiln OS first boot", "size_mb": 16384,
         "image": "flsunt1-sdcard.img.xz",
         "note": "flsunt1-sdcard.img.xz written to the card, as a computer writes it: the T1 "
                 "starts Kiln OS from it, and Kiln fits it to the card on its first start"},
    ],
    "mcucards": [
        {"id": "empty", "label": "Empty", "size_mb": 1024, "files": [],
         "note": "An empty FAT32 card: the boot loader finds nothing to flash. Klipper's "
                 "spi_flash (scripts/spi_flash) writes Robin_nano35.bin to it"},
        {"id": "klipper", "label": "Mainline Klipper", "size_mb": 1024,
         "files": [("Robin_nano35.bin", "klipper.bin")],
         "note": "Robin_nano35.bin: mainline Klipper. Power cycle the printer and the boot "
                 "loader flashes it (and renames it ROBIN_NANO35.CUR)"},
        {"id": "stock", "label": "Stock mainboard firmware", "size_mb": 1024,
         "files": [("Robin_nano35.bin", "stock-mcu.bin")],
         "note": "Robin_nano35.bin: the board's own Klipper, cut from its flash. Power cycle "
                 "and the boot loader puts the board back as it came"},
    ],
}
SIZES_MB = {"sticks": (64, 256, 1024, 4096, 8192, 16384),
            # QEMU's SD cards are a power of 2 in size
            "cards": (8192, 16384, 32768),
            "mcucards": (256, 1024, 8192)}
STATE = {"sticks": "stick.json", "cards": "sdcard.json", "mcucards": "mcucard.json"}
LINK = {"sticks": "stick-plugged.img", "cards": "sdcard-in.img", "mcucards": "mcucard-in.img"}
LABEL = {"sticks": "stick", "cards": "card", "mcucards": "mainboard card"}


class Fail(Exception):
    def __init__(self, status, msg):
        super().__init__(msg)
        self.status = status


def kind_ok(k):
    if k not in TYPES:
        raise Fail(404, "no such kind %r" % k)
    return k


def name_ok(n):
    if not n or not NAME.match(n) or n in (".", "..") or n.endswith(" "):
        raise Fail(400, "bad name %r: letters, digits, '.', '_', '-' and spaces, at most 64" % n)
    return n


def lib(k):
    return os.path.join(MEDIA, kind_ok(k))


def img_path(k, n):
    return os.path.join(lib(k), name_ok(n) + ".img")


def clean_path(k, n):
    return os.path.join(lib(k), ".clean", name_ok(n) + ".img")


def meta_path(k, n):
    return os.path.join(lib(k), ".meta", name_ok(n) + ".json")


def run(*cmd, **kw):
    r = subprocess.run(cmd, capture_output=True, text=True, **kw)
    if r.returncode:
        raise Fail(500, (r.stderr or r.stdout).strip() or "%s failed" % cmd[0])
    return r.stdout


def tmpdir():
    os.makedirs(TMP, exist_ok=True)
    return TMP


def monitor(*cmds):
    """HMP commands on the host board's monitor; their output."""
    s = socket.socket(socket.AF_UNIX)
    s.settimeout(10)
    try:
        s.connect(os.path.join(D, "monitor.sock"))
    except OSError:
        raise Fail(409, "the host board isn't running")

    def until_prompt():
        b = b""
        while not b.endswith(b"(qemu) "):
            c = s.recv(4096)
            if not c:
                break
            b += c
        return b.decode(errors="replace")
    out = []
    with s:
        until_prompt()
        for c in cmds:
            s.sendall(c.encode() + b"\n")
            lines = until_prompt().replace("(qemu) ", "").splitlines()
            out += [x for x in lines[1:] if x.strip()]  # the monitor echoes the command
    return "\n".join(out)


def mcu_qmp(name, **args):
    """One QMP command on the mainboard's QEMU."""
    s = socket.socket(socket.AF_UNIX)
    s.settimeout(10)
    try:
        s.connect(os.path.join(D, "mcu-qmp.sock"))
    except OSError:
        raise Fail(409, "the mainboard isn't running")
    with s:
        f = s.makefile("rwb")
        f.readline()
        for cmd in ({"execute": "qmp_capabilities"}, {"execute": name, "arguments": args}):
            f.write(json.dumps(cmd).encode() + b"\n")
            f.flush()
            while True:
                m = json.loads(f.readline() or b"{}")
                if not m:
                    raise Fail(500, "the mainboard's QMP closed")
                if "error" in m:
                    raise Fail(500, m["error"].get("desc", "QMP error"))
                if "return" in m:
                    break
    return m["return"]


def firmware_version(blob):
    """Klipper's version in a firmware image: the "version" of its data
    dictionary, which it keeps zlib-compressed (what identify sends)."""
    for m in re.finditer(rb"\x78[\x01\x5e\x9c\xda]", blob):
        try:
            d = zlib.decompressobj().decompress(blob[m.start():m.start() + 65536])
            j = json.loads(d)
        except (zlib.error, ValueError):
            continue
        if isinstance(j, dict) and "version" in j:
            return j["version"]
    return None


def app_of(flash):
    """The app in a flash image: from 0x08007000, the erased (0xff) tail cut."""
    return flash[MCU_APP:].rstrip(b"\xff")


def mainboard():
    run_flash = os.path.join(D, "run-mcu-flash.bin")
    first = os.path.join(D, "mcu-flash.bin")
    if not os.path.exists(first):
        return None
    out = {"running": os.path.exists(os.path.join(D, "mcu-qmp.sock")),
           "standin": os.path.exists(os.path.join(D, "standin.pid"))}
    path = run_flash if os.path.exists(run_flash) else first
    with open(path, "rb") as f:
        flash = f.read()
    with open(first, "rb") as f:
        stock = f.read()
    app = app_of(flash)
    # the boot loader erases only the pages it writes: a smaller app leaves
    # the old one's tail after it (its version is found first all the same)
    out.update({"version": firmware_version(app),
                "as_it_came": app == app_of(stock),
                "mtime": int(os.path.getmtime(path))})
    return out


def stock_mcu():
    """stock-mcu.bin: the app cut from mcu-flash.bin (made once, kept in media/)."""
    src = os.path.join(D, "mcu-flash.bin")
    dst = os.path.join(MEDIA, "stock-mcu.bin")
    if not os.path.exists(src):
        return None
    if not os.path.exists(dst) or os.path.getmtime(dst) < os.path.getmtime(src):
        with open(src, "rb") as f:
            app = app_of(f.read())
        with open(dst + ".part", "wb") as f:
            f.write(app)
        os.replace(dst + ".part", dst)
    return dst


# the MKS boot loader takes Robin_nano*.bin scrambled: bytes 320 to 31040
# XORed with this (Klipper's scripts/update_mks_robin.py; it unscrambles
# them as it flashes)
MKS_XOR = bytes([0xA3, 0xBD, 0xAD, 0x0D, 0x41, 0x11, 0xBB, 0x8D, 0xDC, 0x80,
                 0x2D, 0xD0, 0xD2, 0xC4, 0x9B, 0x1E, 0x26, 0xEB, 0xE3, 0x33,
                 0x4A, 0x15, 0xE4, 0x0A, 0xB3, 0xB1, 0x3C, 0x93, 0xBB, 0xAF,
                 0xF7, 0x3E])


def mks_scramble(src, dst):
    with open(src, "rb") as f:
        fw = bytearray(f.read())
    for pos in range(320, min(31040, len(fw))):
        fw[pos] ^= MKS_XOR[pos & 31]
    with open(dst, "wb") as f:
        f.write(fw)


def mks_file(k, fn, src):
    """A build going onto a mainboard card as Robin_nano*.bin goes on
    scrambled, as the board takes it: a temporary file, or None."""
    if k != "mcucards" or not src or not fn.lower().startswith("robin_nano") \
            or not fn.lower().endswith(".bin") or src not in mcu_builds().values():
        return None
    t = tempfile.NamedTemporaryFile(dir=tmpdir(), delete=False)
    t.close()
    mks_scramble(src, t.name)
    return t.name


def mcu_builds():
    """{name: path} of the mainboard firmware there is now."""
    out = {}
    if os.path.isfile(MCU_KLIPPER):
        out["klipper.bin"] = MCU_KLIPPER
    s = stock_mcu()
    if s:
        out["stock-mcu.bin"] = s
    return out


def power_cycle():
    try:
        with open(os.path.join(D, "standin.pid")) as f:
            pid = int(f.read().strip())
        os.kill(pid, signal.SIGUSR1)
    except (OSError, ValueError):
        raise Fail(409, "the stock host isn't running (no standin.pid)")


def ppm_png(ppm):
    '''A binary PPM (P6, 8-bit) as a PNG: rows of filter 0, deflated'''
    parts, i = [], 0
    while len(parts) < 4:
        while ppm[i:i + 1].isspace():
            i += 1
        if ppm[i:i + 1] == b"#":
            i = ppm.index(b"\n", i) + 1
            continue
        j = i
        while not ppm[j:j + 1].isspace():
            j += 1
        parts.append(ppm[i:j])
        i = j
    if parts[0] != b"P6" or parts[3] != b"255":
        raise Fail(500, "screendump: not an 8-bit P6")
    w, h = int(parts[1]), int(parts[2])
    px = ppm[i + 1:i + 1 + w * h * 3]
    raw = b"".join(b"\0" + px[y * w * 3:(y + 1) * w * 3] for y in range(h))

    def chunk(t, d):
        return struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xffffffff)
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(raw, 3)) + chunk(b"IEND", b""))


class BoardScreen:
    """The board's display: QMP screendump on standin.py's screen-qmp.sock,
    one connection kept while the board runs, a frame at most every 0.2 s
    whoever asks"""
    def __init__(self):
        self.lock = threading.Lock()
        self.sock = None
        self.buf = b""
        self.png = None
        self.at = 0.0

    def _line(self):
        while b"\n" not in self.buf:
            d = self.sock.recv(65536)
            if not d:
                raise OSError("closed")
            self.buf += d
        line, self.buf = self.buf.split(b"\n", 1)
        return json.loads(line)

    def _cmd(self, name, **args):
        self.sock.sendall(json.dumps({"execute": name, "arguments": args}).encode() + b"\n")
        while True:
            r = self._line()
            if "return" in r:
                return r["return"]
            if "error" in r:
                raise OSError(r["error"].get("desc", "QMP error"))
            # an event: not ours

    def _connect(self):
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.settimeout(5)
        s.connect(os.path.join(D, "screen-qmp.sock"))
        self.sock, self.buf = s, b""
        self._line()  # the greeting
        self._cmd("qmp_capabilities")

    def frame(self):
        with self.lock:
            if self.png and time.monotonic() - self.at < 0.2:
                return self.png
            out = os.path.join(D, "screen.png")
            for attempt in (0, 1):
                try:
                    if not self.sock:
                        self._connect()
                    self._cmd("screendump", filename=out + ".ppm")
                    break
                except OSError:
                    if self.sock:
                        self.sock.close()
                    self.sock = None
                    if attempt:
                        raise Fail(503, "the board is off or starting")
            # PPM (this QEMU has no libpng) to PNG
            with open(out + ".ppm", "rb") as f:
                self.png = ppm_png(f.read())
            self.at = time.monotonic()
            return self.png


SCREEN = BoardScreen()


def set_power(on):
    off = os.path.join(D, "power-off")
    if on:
        if not os.path.exists(off):
            return
        os.unlink(off)
    else:
        if os.path.exists(off):
            return
        open(off, "w").close()
    try:
        power_cycle()
    except Fail:
        # the host isn't running: it starts as the file says
        pass


def mcu_reset():
    # standin.py makes run-mcu-flash.bin again from mcu-flash.bin when it
    # starts the mainboard and the file is gone. The running mainboard keeps
    # writing to the file it has open (now unlinked) until the power cycle
    # stops it
    if not os.path.exists(os.path.join(D, "standin.pid")):
        raise Fail(409, "the stock host isn't running (no standin.pid)")
    try:
        os.unlink(os.path.join(D, "run-mcu-flash.bin"))
    except OSError:
        pass
    power_cycle()


def inserted(k):
    try:
        with open(os.path.join(D, STATE[kind_ok(k)])) as f:
            j = json.load(f)
    except (OSError, ValueError):
        return None
    img = os.path.realpath(j.get("image", ""))
    base = os.path.realpath(lib(k)) + os.sep
    name = os.path.basename(img)[:-4] if img.startswith(base) and img.endswith(".img") else None
    return {"name": name, "image": img, "ro": j.get("ro") == "on"}


def not_in(k, n):
    p = inserted(k)
    if p and p["name"] == n:
        raise Fail(409, "%s is in the board: take it out first" % n)


def read_meta(k, n):
    try:
        with open(meta_path(k, n)) as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


def write_meta(k, n, meta):
    os.makedirs(os.path.dirname(meta_path(k, n)), exist_ok=True)
    with open(meta_path(k, n), "w") as f:
        json.dump(meta, f)


def sparse_copy(src, dst):
    """src to dst, holes kept (a 16 GB card with 200 MB on it copies 200 MB)."""
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    tmp = dst + ".part"
    run("cp", "--sparse=always", src, tmp)
    os.replace(tmp, dst)


# ------------------------------------------------------------ what is on them

def stick_files(img):
    files, free = [], None
    try:
        out = run("mdir", "-i", img + PART, "-a", "::/")
    except Fail:
        return files, free
    # "NAME     EXT      size date  time  long name" (or <DIR>), then totals
    row = re.compile(r"^(\S+)\s+(\S*?)\s+(<DIR>|\d+)\s+(\d{4}-\d\d-\d\d)\s+(\d+:\d\d)\s*(.*)$")
    for line in out.splitlines():
        m = row.match(line)
        if m:
            short = m.group(1) + ("." + m.group(2) if m.group(2) else "")
            files.append({"name": m.group(6).strip() or short,
                          "size": None if m.group(3) == "<DIR>" else int(m.group(3)),
                          "modified": "%s %s" % (m.group(4), m.group(5))})
            continue
        m = re.search(r"^\s+([\d ]+) bytes free", line)
        if m:
            free = int(m.group(1).replace(" ", ""))
    return files, free


def card_parts(img):
    """The card's GPT partitions [{name, size}] (none on a blank card), and
    whether the boot ROM finds a loader on it."""
    with open(img, "rb") as f:
        f.seek(64 * 512)
        loader = f.read(4) in LOADER_MAGIC
        f.seek(512)
        h = f.read(92)
        if h[:8] != b"EFI PART":
            return [], loader
        lba, count, esize = struct.unpack_from("<QII", h, 72)
        f.seek(lba * 512)
        table = f.read(count * esize)
    parts = []
    for i in range(count):
        e = table[i * esize:(i + 1) * esize]
        if e[:16] == b"\0" * 16:
            continue
        first, last = struct.unpack_from("<QQ", e, 32)
        parts.append({"name": e[56:128].decode("utf-16-le", "replace").rstrip("\0") or "p%d" % (i + 1),
                      "size": (last - first + 1) * 512})
    return parts, loader


def info(k, n):
    img = img_path(k, n)
    st = os.stat(img)
    meta = read_meta(k, n)
    out = {"name": n, "size": st.st_size, "used": st.st_blocks * 512, "mtime": int(st.st_mtime),
           "type": meta.get("type"), "made": meta.get("made"), "build": meta.get("build"),
           "clean": os.path.exists(clean_path(k, n))}
    if k in FAT:
        out["files"], out["free"] = stick_files(img)
    else:
        out["parts"], out["loader"] = card_parts(img)
    return out


def builds():
    out = [{"name": os.path.basename(p), "id": str(i), "size": os.path.getsize(p),
            "mtime": int(os.path.getmtime(p))}
           for i, p in enumerate(BUILDS) if os.path.isfile(p)]
    out += [{"name": n, "id": n, "size": 0, "mtime": 0} for n in EMPTY_BUILDS]
    out += [{"name": n, "id": n, "size": os.path.getsize(p), "mtime": int(os.path.getmtime(p))}
            for n, p in mcu_builds().items()]
    return out


def build_source(bid):
    mcu = mcu_builds()
    if bid in mcu:
        return mcu[bid]
    for b in builds():
        if b["id"] == bid:
            return None if bid in EMPTY_BUILDS else BUILDS[int(bid)]
    raise Fail(404, "no build %s" % bid)


def type_needs(t):
    return [b for _, b in t.get("files", []) if b] + ([t["image"]] if t.get("image") else [])


def types(k):
    have = {b["name"] for b in builds()}
    return [{"id": t["id"], "label": t["label"], "size_mb": t["size_mb"], "note": t["note"],
             "files": [f for f, _ in t.get("files", [])],
             "missing": [b for b in type_needs(t) if b not in have]}
            for t in TYPES[k]]


def library():
    out = {"builds": builds(), "board": os.path.exists(os.path.join(D, "monitor.sock")),
           "power": not os.path.exists(os.path.join(D, "power-off")),
           "mainboard": mainboard(), "transfers": transfers(), "kinds": {}}
    for k in TYPES:
        os.makedirs(lib(k), exist_ok=True)
        names = sorted(f[:-4] for f in os.listdir(lib(k)) if f.endswith(".img") and NAME.match(f[:-4]))
        out["kinds"][k] = {"items": [info(k, n) for n in names], "inserted": inserted(k),
                           "types": types(k), "sizes_mb": SIZES_MB[k]}
    return out


# ------------------------------------------------------------ changes

def make(k, n, size_mb, type_id):
    img = img_path(k, n)
    t = next((t for t in TYPES[k] if t["id"] == type_id), None)
    if t is None:
        raise Fail(400, "no %s type %s" % (LABEL[k], type_id))
    size_mb = size_mb or t["size_mb"]
    if size_mb not in SIZES_MB[k]:
        raise Fail(400, "size_mb: one of %s" % (SIZES_MB[k],))
    if os.path.exists(img):
        raise Fail(409, "%s exists" % n)
    by_name = {b["name"]: b for b in builds()}
    missing = [b for b in type_needs(t) if b not in by_name]
    if missing:
        raise Fail(409, "no %s to put on it (KS_STOCK_BUILDS)" % ", ".join(missing))
    os.makedirs(lib(k), exist_ok=True)
    used = {}
    try:
        if k in FAT:
            run(USB_SH, "make", img, str(size_mb), env=dict(os.environ, STOCK_DIR=D))
            for fn, b in t["files"]:
                if b is None:
                    with tempfile.NamedTemporaryFile(dir=tmpdir()) as e:
                        run("mcopy", "-o", "-i", img + PART, e.name, "::/" + fn)
                else:
                    src = build_source(by_name[b]["id"])
                    put = mks_file(k, fn, src)
                    try:
                        run("mcopy", "-o", "-i", img + PART, put or src, "::/" + fn)
                    finally:
                        if put:
                            os.unlink(put)
                    used[fn] = {"build": src, "mtime": int(os.path.getmtime(src))}
        else:
            with open(img, "wb") as f:
                f.truncate(size_mb << 20)
            if t["image"]:
                src = build_source(by_name[t["image"]]["id"])
                write_image(src, img, size_mb << 20)
                used[t["image"]] = {"build": src, "mtime": int(os.path.getmtime(src))}
        sparse_copy(img, clean_path(k, n))
        write_meta(k, n, {"type": t["id"], "made": int(time.time()), "build": used})
    except Fail:
        for f in (img, clean_path(k, n)):
            if os.path.exists(f):
                os.unlink(f)
        raise


def write_image(src, img, size):
    """src (an .img, or .img.xz/.gz) onto img from its start, zeros left as
    holes, as a computer writes a card image."""
    cat = {".xz": ["xz", "-dc"], ".gz": ["gzip", "-dc"]}.get(os.path.splitext(src)[1], ["cat"])
    with open(img, "r+b") as out:
        p = subprocess.Popen(cat + [src], stdout=subprocess.PIPE)
        pos = 0
        while True:
            c = p.stdout.read(1 << 20)
            if not c:
                break
            if pos + len(c) > size:
                p.kill()
                raise Fail(409, "%s is bigger than the card" % os.path.basename(src))
            if c.count(0) != len(c):
                out.seek(pos)
                out.write(c)
            pos += len(c)
        if p.wait():
            raise Fail(500, "couldn't unpack %s" % os.path.basename(src))


def remove(k, n):
    img = img_path(k, n)
    not_in(k, n)
    if not os.path.exists(img):
        raise Fail(404, "no %s %s" % (LABEL[k], n))
    for f in (img, clean_path(k, n), meta_path(k, n)):
        if os.path.exists(f):
            os.unlink(f)


def reset(k, n):
    not_in(k, n)
    if not os.path.exists(clean_path(k, n)):
        raise Fail(409, "%s has no clean state: save one first" % n)
    sparse_copy(clean_path(k, n), img_path(k, n))


def save_clean(k, n):
    if not os.path.exists(img_path(k, n)):
        raise Fail(404, "no %s %s" % (LABEL[k], n))
    not_in(k, n)
    sparse_copy(img_path(k, n), clean_path(k, n))


def put_file(n, fn, src, k="sticks"):
    img = img_path(k, n)
    name_ok(fn)
    if not os.path.exists(img):
        raise Fail(404, "no %s %s" % (LABEL[k], n))
    not_in(k, n)
    run("mcopy", "-o", "-i", img + PART, src, "::/" + fn)


def insert(k, n, ro):
    img = img_path(k, n)
    if not os.path.exists(img):
        raise Fail(404, "no %s %s" % (LABEL[k], n))
    if inserted(k):
        raise Fail(409, "a %s is in: take it out first" % LABEL[k])
    if k == "mcucards":
        link = os.path.join(D, LINK[k])
        if os.path.lexists(link):
            os.unlink(link)
        os.symlink(img, link)
        # in over the mainboard's restarts (standin.py puts it in at start)
        with open(os.path.join(D, STATE[k]), "w") as f:
            json.dump({"image": img, "ro": "off"}, f)
        if os.path.exists(os.path.join(D, "mcu-qmp.sock")):
            mcu_qmp("qom-set", path="/machine", property="sdcard", value=link)
        return
    if not os.path.exists(os.path.join(D, "monitor.sock")):
        raise Fail(409, "the host board isn't running")
    if k == "sticks":
        run(*([USB_SH, "insert", img] + (["ro"] if ro else [])), env=dict(os.environ, STOCK_DIR=D))
        return
    link = os.path.join(D, LINK[k])
    if os.path.lexists(link):
        os.unlink(link)
    os.symlink(img, link)
    out = monitor("change sdcard %s raw %s" % (link, "read-only" if ro else "read-write"))
    if out.strip():
        os.unlink(link)
        raise Fail(500, out.strip())
    with open(os.path.join(D, STATE[k]), "w") as f:
        json.dump({"image": img, "ro": "on" if ro else "off"}, f)


def eject(k):
    if not inserted(k):
        return
    if k == "sticks":
        run(USB_SH, "eject", env=dict(os.environ, STOCK_DIR=D))
        return
    os.unlink(os.path.join(D, STATE[k]))
    if k == "mcucards":
        try:
            if os.path.exists(os.path.join(D, "mcu-qmp.sock")):
                mcu_qmp("qom-set", path="/machine", property="sdcard", value="")
        finally:
            if os.path.lexists(os.path.join(D, LINK[k])):
                os.unlink(os.path.join(D, LINK[k]))
        return
    try:
        monitor("eject -f sdcard")
    finally:
        if os.path.lexists(os.path.join(D, LINK[k])):
            os.unlink(os.path.join(D, LINK[k]))


# ------------------------------------------------------------ the mainboard's data transfers

def transfers():
    try:
        with open(os.path.join(D, TRANSFERS)) as f:
            mode = json.load(f).get("mode")
    except (OSError, ValueError, AttributeError):
        mode = None
    return mode if mode in TRANSFER_MODES else "emulated"


def set_transfers(mode):
    if mode not in TRANSFER_MODES:
        raise Fail(400, "mode: one of %s" % ", ".join(TRANSFER_MODES))
    path = os.path.join(D, TRANSFERS)
    with open(path + ".part", "w") as f:
        json.dump({"mode": mode}, f)
    os.replace(path + ".part", path)


def simulated_only():
    if transfers() != "simulated":
        raise Fail(409, "the mainboard's data transfers are emulated: set them to simulated "
                        "(the Storage card's Mainboard transfers)")
    if not os.path.exists(os.path.join(D, "mcu-qmp.sock")):
        raise Fail(409, "the mainboard isn't running")


def mcu_memory(addr, n):
    """n bytes of the running mainboard's memory at addr (QMP pmemsave)."""
    if n <= 0 or not any(a <= addr and addr + n <= a + size for a, size in MCU_MEMORY):
        raise Fail(400, "only the mainboard's flash, chip ID and option bytes")
    with tempfile.TemporaryDirectory(dir=tmpdir()) as t:
        out = os.path.join(t, "memory.bin")
        mcu_qmp("pmemsave", val=addr, size=n, filename=out)
        with open(out, "rb") as f:
            data = f.read()
    if len(data) != n:
        raise Fail(500, "the mainboard gave %d of %d bytes" % (len(data), n))
    return data


def mcu_card():
    """The image of the card in the mainboard's slot."""
    p = inserted("mcucards")
    if not p:
        raise Fail(409, "no card in the mainboard's microSD slot")
    return p["image"]


def mcu_card_spi():
    """The card as SPI access leaves it: in SPI mode until the power goes, so
    the boot loader doesn't see it at a reset (as after Klipper's spi_flash)."""
    mcu_qmp("qom-set", path="/machine", property="sdcard-spi", value=True)


def mcu_card_find(img, fn):
    """fn's name on the card as the card has it (FAT ignores case), or 404."""
    for f in stick_files(img)[0]:
        if f["name"].lower() == fn.lower() and f["size"] is not None:
            return f["name"]
    raise Fail(404, "no file %s on the mainboard's card" % fn)


# ------------------------------------------------------------ HTTP

class Handler(BaseHTTPRequestHandler):
    server_version = "kiln-sim-stock-media"

    def log_message(self, fmt, *args):
        sys.stderr.write("media: " + fmt % args + "\n")

    def reply(self, status, obj):
        body = json.dumps(obj).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def body_json(self):
        n = int(self.headers.get("Content-Length") or 0)
        if n > 65536:
            raise Fail(413, "too big")
        try:
            return json.loads(self.rfile.read(n) or b"{}")
        except ValueError:
            raise Fail(400, "not JSON")

    def handle_any(self, method):
        if method == "GET" and urllib.parse.urlsplit(self.path).path == "/screen.png":
            try:
                png = SCREEN.frame()
            except Fail as e:
                return self.reply(e.status, {"error": str(e)})
            self.send_response(200)
            self.send_header("Content-Type", "image/png")
            self.send_header("Content-Length", str(len(png)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(png)
            return
        try:
            u = urllib.parse.urlsplit(self.path)
            parts = [urllib.parse.unquote(p) for p in u.path.strip("/").split("/") if p]
            if parts[:1] == ["mainboard"]:
                return self.mainboard_call(method, parts[1:], urllib.parse.parse_qs(u.query))
            self.dispatch(method, parts, urllib.parse.parse_qs(u.query))
            self.reply(200, library())
        except Fail as e:
            self.reply(e.status, {"error": str(e)})
        except Exception as e:  # noqa: BLE001 - the page shows it
            self.reply(500, {"error": "%s: %s" % (type(e).__name__, e)})

    def reply_bytes(self, data):
        self.send_response(200)
        self.send_header("Content-Type", "application/octet-stream")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def mainboard_call(self, method, parts, query):
        """The guest's calls for simulated data transfers (the docstring)."""
        if method == "GET" and parts == ["transfers"]:
            return self.reply(200, {"mode": transfers()})
        simulated_only()
        if method == "GET" and parts == ["memory"]:
            try:
                addr = int((query.get("addr") or [""])[0], 0)
                n = int((query.get("len") or [""])[0], 0)
            except ValueError:
                raise Fail(400, "addr and len: numbers")
            return self.reply_bytes(mcu_memory(addr, n))
        if method == "POST" and parts == ["reset"]:
            mcu_qmp("system_reset")
            return self.reply(200, {"reset": True})
        if parts[:1] != ["card"] or len(parts) > 2:
            raise Fail(404, "no such call")
        if len(parts) == 1:
            if method != "GET":
                raise Fail(404, "no such call")
            with LOCK:
                files = [f for f in stick_files(mcu_card())[0] if f["name"] not in (".", "..")]
                mcu_card_spi()
            return self.reply(200, {"files": files})
        fn = name_ok(parts[1])
        if method == "PUT":
            length = int(self.headers.get("Content-Length") or -1)
            if length < 0:
                raise Fail(411, "Content-Length needed")
            if length > MCU_FILE_MAX:
                raise Fail(413, "bigger than %d bytes" % MCU_FILE_MAX)
            data = self.rfile.read(length)
            if len(data) != length:
                raise Fail(400, "upload cut short")
            with LOCK, tempfile.TemporaryDirectory(dir=tmpdir()) as t:
                src = os.path.join(t, "file")
                with open(src, "wb") as f:
                    f.write(data)
                run("mcopy", "-o", "-i", mcu_card() + PART, src, "::/" + fn)
                mcu_card_spi()
            return self.reply(200, {"name": fn, "size": length})
        if method == "GET":
            with LOCK, tempfile.TemporaryDirectory(dir=tmpdir()) as t:
                img = mcu_card()
                out = os.path.join(t, "file")
                run("mcopy", "-n", "-i", img + PART, "::/" + mcu_card_find(img, fn), out)
                mcu_card_spi()
                with open(out, "rb") as f:
                    data = f.read()
            return self.reply_bytes(data)
        if method == "DELETE":
            with LOCK:
                img = mcu_card()
                run("mdel", "-i", img + PART, "::/" + mcu_card_find(img, fn))
                mcu_card_spi()
            return self.reply(200, {"removed": fn})
        raise Fail(404, "no such call")

    def dispatch(self, method, parts, query):
        if method == "GET" and parts == ["media"]:
            return
        if method == "POST" and parts in (["insert"], ["eject"]):
            j = self.body_json()
            k = kind_ok(str(j.get("kind") or "sticks"))
            with LOCK:
                if parts == ["insert"]:
                    insert(k, str(j.get("name", "")), bool(j.get("ro")))
                else:
                    eject(k)
            return
        if method == "POST" and parts == ["power"]:
            on = bool(self.body_json().get("on"))
            with LOCK:
                set_power(on)
            return
        if method == "POST" and parts in (["power-cycle"], ["mcu-reset"]):
            with LOCK:
                (power_cycle if parts == ["power-cycle"] else mcu_reset)()
            return
        if method == "POST" and parts == ["transfers"]:
            set_transfers(str(self.body_json().get("mode", "")))
            return
        if not parts or parts[0] not in TYPES:
            raise Fail(404, "no such call")
        k = parts[0]
        if method == "POST" and len(parts) == 1:
            j = self.body_json()
            with LOCK:
                make(k, str(j.get("name", "")), int(j.get("size_mb") or 0),
                     str(j.get("type") or TYPES[k][0]["id"]))
            return
        if len(parts) == 2 and method == "DELETE":
            with LOCK:
                remove(k, parts[1])
            return
        if len(parts) == 3 and method == "POST" and parts[2] in ("reset", "clean"):
            with LOCK:
                (reset if parts[2] == "reset" else save_clean)(k, parts[1])
            return
        if k in FAT and len(parts) == 4 and parts[2] == "files":
            n, fn = parts[1], parts[3]
            if method == "PUT":
                self.upload(n, fn, k)
                return
            if method == "POST":
                with LOCK:
                    src = build_source((query.get("build") or [""])[0])
                    if src is None:
                        with tempfile.NamedTemporaryFile(dir=tmpdir()) as t:
                            put_file(n, fn, t.name, k)
                    else:
                        put = mks_file(k, fn, src)
                        try:
                            put_file(n, fn, put or src, k)
                        finally:
                            if put:
                                os.unlink(put)
                return
            if method == "DELETE":
                with LOCK:
                    img = img_path(k, n)
                    name_ok(fn)
                    not_in(k, n)
                    try:
                        run("mdel", "-i", img + PART, "::/" + fn)
                    except Fail:  # a folder (the Kiln installer leaves one)
                        run("mdeltree", "-i", img + PART, "::/" + fn)
                return
        raise Fail(404, "no such call")

    def upload(self, n, fn, k="sticks"):
        name_ok(fn)
        img = img_path(k, n)
        if not os.path.exists(img):
            raise Fail(404, "no %s %s" % (LABEL[k], n))
        length = int(self.headers.get("Content-Length") or -1)
        if length < 0:
            raise Fail(411, "Content-Length needed")
        if length > os.path.getsize(img):
            raise Fail(413, "bigger than the stick")
        with tempfile.NamedTemporaryFile(dir=tmpdir()) as t:
            left = length
            while left:
                c = self.rfile.read(min(left, 1 << 20))
                if not c:
                    raise Fail(400, "upload cut short")
                t.write(c)
                left -= len(c)
            t.flush()
            with LOCK:
                put_file(n, fn, t.name, k)

    def do_GET(self):
        self.handle_any("GET")

    def do_POST(self):
        self.handle_any("POST")

    def do_PUT(self):
        self.handle_any("PUT")

    def do_DELETE(self):
        self.handle_any("DELETE")


def main():
    for k in TYPES:
        os.makedirs(lib(k), exist_ok=True)
    shutil.rmtree(TMP, ignore_errors=True)
    srv = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    sys.stderr.write("media: %s on 127.0.0.1:%d\n" % (MEDIA, PORT))
    srv.serve_forever()


if __name__ == "__main__":
    main()
