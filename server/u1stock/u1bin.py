#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-2.0-or-later
"""Snapmaker U1 firmware files (.bin): read them, take them apart, and build
one for Kiln OS that the printer's own Local Update installs.

A U1 .bin is three containers, one inside the other:

  upfile   Snapmaker's: a 64-byte header and four 32-byte entries (bytes
           swapped through a fixed table, 16-bit sum checks, MD5 per file):
           update.img, at32f403a.bin (main board), at32f415.bin (tool
           heads), MCU_DESC; since 2.0.0 one more file after them
           (gd32h757.bin, the newer main board).
  RKFW     update.img, Rockchip's: a 0x66-byte header, the loader, the
           RKAF image, and the MD5 of all of it as 32 hex digits.
  RKAF     Rockchip's: a 2048-byte header naming up to 16 parts (partition,
           file, where on the eMMC), the files in 2048-byte blocks (a file
           two partitions share is stored once), a CRC at the end.
           parameter.txt is wrapped: "PARM", length, text, CRC.

Nothing in them is signed: the printer checks the sums and MD5s only.

  info    FILE.bin                 what is in it
  unpack  FILE.bin DIR             every file, plus manifest.json
  pack    DIR OUT.bin              the reverse (a stock .bin comes back
                                   byte for byte)
  build   --stock STOCK.bin -o OUT.bin --version V [--date D]
          [--set NAME=FILE ...]    a stock .bin with files replaced:
                                   boot.img, rootfs.img (both slots),
                                   uboot.img, misc.img, oem.img,
                                   userdata.img, parameter.txt,
                                   MiniLoaderAll.bin, at32f403a.bin,
                                   at32f415.bin, gd32h757.bin, MCU_DESC
  check   FILE.bin                 unpack and pack in memory, compare

build starts from a stock .bin because the loader, U-Boot and the MCU
firmware are Snapmaker's: they come from the file the user downloaded, and
never from this repository.
"""
import argparse
import hashlib
import json
import os
import re
import struct
import sys

###########################################################################
# upfile
###########################################################################

_MAP = bytes.fromhex(
    "00a2e90ede64ee12463be779a5805533323c0b7ececc5937019b4ec1ab187211"
    "9c5be58de80d699729d9c5af4a617a6339c6bcd092ae7fdd6c073ab991f7c745"
    "3440b52844e6cb4d3d9e942b60d22f3e67d652d3a8d4f81adaec707ca01d064f"
    "6e2db836f04322bdb4829deba45676e425159871c35049770 8fb4723aa8a20fc"
    "f68c85301ec962ba530ff257517b131f96c0357387dbb7a3ed905f9adce3e10a"
    "1b17ea41fe5826cd05c202886a9f9374e22a09ac815c1cf38bfa84a1d75dbe75"
    "38e0a62c2e6686ef5468b6a9f50cf9b3bf14b2fdbbd504f4a748f16d6b997d4b"
    "b0ad2195d1cfc424ca8eb18316df1910274c6f313f5a6578c8d803895e8f42ff"
    .replace(" ", ""))
_DECODE = _MAP
_ENCODE = bytes(_MAP.index(i) for i in range(256))

UP_MAGIC = b'SNMK'
UP_HEADER = '>4sHH24s14sHII8s'      # magic is stored as the bytes "SNMK"
UP_ENTRY = '>HHQI16s'
UP_EXT = '>HHHHHII16s'
UP_NAMES = ['update.img', 'at32f403a.bin', 'at32f415.bin', 'MCU_DESC']


def _sum16(b):
    return sum(b) & 0xffff


def _checked(raw, at, what):
    """a decoded record whose 16-bit sum (taken with the field zeroed) is at"""
    want, = struct.unpack_from('>H', raw, at)
    if _sum16(raw[:at] + b'\0\0' + raw[at + 2:]) != want:
        sys.exit("u1bin: %s: checksum doesn't match" % what)


def _with_sum(raw, at):
    return raw[:at] + struct.pack('>H', _sum16(raw)) + raw[at + 2:]


def upfile_parse(b):
    """{'magic_ver', 'version', 'build_date', 'reserved', 'files': [(name,
    type, data)], 'ext': (ver, type, name, data) or None}"""
    hs, es = struct.calcsize(UP_HEADER), struct.calcsize(UP_ENTRY)
    raw = b[:hs].translate(_DECODE)
    magic, magic_ver, _cs, version, date, files, ext_off, ext_size, reserved = \
        struct.unpack(UP_HEADER, raw)
    if magic != UP_MAGIC:
        sys.exit("u1bin: not a Snapmaker firmware file (magic %r)" % magic)
    _checked(raw, 6, "header")
    out = {'magic_ver': magic_ver, 'version': version.rstrip(b'\0 ').decode(),
           'build_date': date.rstrip(b'\0 ').decode(), 'reserved': reserved.hex(),
           'files': [], 'ext': None}
    if files > len(UP_NAMES):
        sys.exit("u1bin: %d files in the header (4 known)" % files)
    for i in range(files):
        raw = b[hs + i * es:hs + (i + 1) * es].translate(_DECODE)
        _checked(raw, 2, "entry %d" % i)
        typ, _cs, off, size, md5 = struct.unpack(UP_ENTRY, raw)
        data = b[off:off + size]
        if hashlib.md5(data).digest() != md5:
            sys.exit("u1bin: %s: MD5 doesn't match" % UP_NAMES[i])
        out['files'].append((UP_NAMES[i], typ, data))
    if ext_size:
        xs = struct.calcsize(UP_EXT)
        raw = b[ext_off:ext_off + ext_size].translate(_DECODE)
        _checked(raw, 4, "extra entry")
        ver, _len, _cs, typ, name_len, off, size, md5 = struct.unpack_from(UP_EXT, raw)
        name = raw[xs:xs + name_len].decode()
        data = b[off:off + size]
        if hashlib.md5(data).digest() != md5:
            sys.exit("u1bin: %s: MD5 doesn't match" % name)
        out['ext'] = (ver, typ, name, data)
    return out


def upfile_build(u):
    hs, es = struct.calcsize(UP_HEADER), struct.calcsize(UP_ENTRY)
    off = hs + len(UP_NAMES) * es
    entries = b''
    body = b''
    for name, typ, data in u['files']:
        raw = struct.pack(UP_ENTRY, typ, 0, off, len(data), hashlib.md5(data).digest())
        entries += _with_sum(raw, 2).translate(_ENCODE)
        body += data
        off += len(data)
    ext_off = ext_size = 0
    if u['ext']:
        ver, typ, name, data = u['ext']
        nm = name.encode()
        ext_off, ext_size = off, struct.calcsize(UP_EXT) + len(nm)
        raw = struct.pack(UP_EXT, ver, ext_size - 4, 0, typ, len(nm),
                          off + ext_size, len(data), hashlib.md5(data).digest()) + nm
        body += _with_sum(raw, 4).translate(_ENCODE) + data
    raw = struct.pack(UP_HEADER, UP_MAGIC, u['magic_ver'], 0, u['version'].encode(),
                      u['build_date'].encode(), len(u['files']), ext_off, ext_size,
                      bytes.fromhex(u['reserved']))
    return _with_sum(raw, 6).translate(_ENCODE) + entries + body


###########################################################################
# RKFW (update.img) and RKAF
###########################################################################

def _crc_table():
    t = []
    for i in range(256):
        c = i << 24
        for _ in range(8):
            c = ((c << 1) ^ 0x04c10db7) if c & 0x80000000 else (c << 1)
            c &= 0xffffffff
        t.append(c)
    return t


_CRC = _crc_table()


def rkcrc(b, crc=0):
    t = _CRC
    for x in b:
        crc = ((crc << 8) & 0xffffffff) ^ t[(crc >> 24) ^ x]
    return crc


BLOCK = 2048
PART = '<32s60s5I'           # name, file, nand_size, pos, nand_addr, padded, size
PARTS_AT = 0x8c
MAX_PARTS = 16


def _pad(b):
    return b + b'\0' * (-len(b) % BLOCK)


def rkfw_parse(b):
    """{'header': hex of the 0x66 bytes, 'loader': bytes, 'rkaf': {...}}"""
    if b[:4] != b'RKFW':
        sys.exit("u1bin: update.img is not RKFW")
    head_len, = struct.unpack_from('<H', b, 4)
    lo, ll, io, il = struct.unpack_from('<4I', b, 25)
    if hashlib.md5(b[:-32]).hexdigest().encode() != b[-32:]:
        sys.exit("u1bin: update.img: MD5 doesn't match")
    if head_len != 0x66 or lo != head_len or io != lo + ll or io + il != len(b) - 32:
        sys.exit("u1bin: update.img: a layout this tool doesn't know")
    return {'header': b[:head_len].hex(), 'loader': b[lo:lo + ll],
            'rkaf': rkaf_parse(b[io:io + il])}


def rkfw_build(f):
    h = bytearray.fromhex(f['header'])
    a = rkaf_build(f['rkaf'])
    struct.pack_into('<4I', h, 25, len(h), len(f['loader']), len(h) + len(f['loader']), len(a))
    b = bytes(h) + f['loader'] + a
    return b + hashlib.md5(b).hexdigest().encode()


def rkaf_parse(a):
    """{'header': hex of the 2048 bytes (parts blanked), 'parts': [[name,
    file, nand_size, nand_addr]], 'files': {file: bytes}}"""
    if a[:4] != b'RKAF':
        sys.exit("u1bin: no RKAF image in update.img")
    length, = struct.unpack_from('<I', a, 4)
    if length + 4 != len(a) or struct.pack('<I', rkcrc(a[:length])) != a[length:]:
        sys.exit("u1bin: RKAF: length or CRC doesn't match")
    n, = struct.unpack_from('<I', a, 0x88)
    parts, files = [], {}
    for i in range(n):
        name, fn, nand_size, pos, nand_addr, _padded, size = \
            struct.unpack_from(PART, a, PARTS_AT + i * struct.calcsize(PART))
        name, fn = name.rstrip(b'\0').decode(), fn.rstrip(b'\0').decode()
        parts.append([name, fn, nand_size, nand_addr])
        if fn == 'SELF' or fn in files:
            continue
        data = a[pos:pos + size]
        if name == 'parameter':
            plen, = struct.unpack_from('<I', data, 4)
            if data[:4] != b'PARM' or struct.pack('<I', rkcrc(data[8:8 + plen])) != data[8 + plen:]:
                sys.exit("u1bin: parameter: wrapper or CRC doesn't match")
            data = data[8:8 + plen]
        files[fn] = data
    head = bytearray(a[:BLOCK])
    head[PARTS_AT:PARTS_AT + MAX_PARTS * struct.calcsize(PART)] = \
        b'\0' * (MAX_PARTS * struct.calcsize(PART))
    return {'header': bytes(head).hex(), 'parts': parts, 'files': files}


def rkaf_build(r):
    head = bytearray.fromhex(r['header'])
    body = b''
    placed = {}
    ps = struct.calcsize(PART)
    selfs = []
    for i, (name, fn, nand_size, nand_addr) in enumerate(r['parts']):
        if fn == 'SELF':
            selfs.append(i)
            pos = size = 0
        elif fn in placed:
            pos, size = placed[fn]
        else:
            data = r['files'][fn]
            if name == 'parameter':
                data = b'PARM' + struct.pack('<I', len(data)) + data + \
                    struct.pack('<I', rkcrc(data))
            limit = nand_size * 512
            if nand_size not in (0, 0xffffffff) and len(data) > limit:
                sys.exit("u1bin: %s is %d bytes, partition %s holds %d"
                         % (fn, len(data), name, limit))
            pos, size = BLOCK + len(body), len(data)
            body += _pad(data)
            placed[fn] = (pos, size)
        struct.pack_into(PART, head, PARTS_AT + i * ps, name.encode(), fn.encode(),
                         nand_size, pos, nand_addr, (size + BLOCK - 1) // BLOCK, size)
    length = BLOCK + len(body)
    for i in selfs:
        name, fn, nand_size, nand_addr = r['parts'][i]
        struct.pack_into(PART, head, PARTS_AT + i * ps, name.encode(), fn.encode(),
                         nand_size, 0, nand_addr, (length + 4 + 511) // 512 * 512, length + 4)
    struct.pack_into('<I', head, 4, length)
    struct.pack_into('<I', head, 0x88, len(r['parts']))
    a = bytes(head) + body
    return a + struct.pack('<I', rkcrc(a))


###########################################################################
# Commands
###########################################################################

def parse(path):
    with open(path, 'rb') as f:
        b = f.read()
    u = upfile_parse(b)
    fw = rkfw_parse(u['files'][0][2])
    return b, u, fw


def build_bin(u, fw):
    files = [(n, t, rkfw_build(fw) if n == 'update.img' else d) for n, t, d in u['files']]
    return upfile_build(dict(u, files=files))


def info(a):
    _b, u, fw = parse(a.bin)
    print("version %s, built %s, format %d" % (u['version'], u['build_date'], u['magic_ver']))
    for name, typ, data in u['files']:
        print("  %-16s type %d  %10d bytes  md5 %s" % (name, typ, len(data), hashlib.md5(data).hexdigest()))
    if u['ext']:
        ver, typ, name, data = u['ext']
        print("  %-16s type %d  %10d bytes  md5 %s (extra)" % (name, typ, len(data), hashlib.md5(data).hexdigest()))
    r = fw['rkaf']
    print("update.img: loader %d bytes, %d parts" % (len(fw['loader']), len(r['parts'])))
    for name, fn, nand_size, nand_addr in r['parts']:
        where = "" if nand_addr == 0xffffffff else "sector %d" % nand_addr
        size = "" if nand_size in (0, 0xffffffff) else ", %d MiB" % (nand_size // 2048)
        data = r['files'].get(fn, b'')
        print("  %-12s %-18s %10d bytes  %s%s" % (name, fn, len(data), where, size))


def unpack(a):
    _b, u, fw = parse(a.bin)
    os.makedirs(a.dir, exist_ok=False)

    def put(name, data):
        with open(os.path.join(a.dir, name), 'wb') as f:
            f.write(data)
    for name, _typ, data in u['files'][1:]:
        put(name, data)
    if u['ext']:
        put(u['ext'][2], u['ext'][3])
    put('loader.bin', fw['loader'])
    for fn, data in fw['rkaf']['files'].items():
        put(fn, data)
    man = {'magic_ver': u['magic_ver'], 'version': u['version'],
           'build_date': u['build_date'], 'reserved': u['reserved'],
           'types': [t for _n, t, _d in u['files']],
           'ext': list(u['ext'][:3]) if u['ext'] else None,
           'rkfw_header': fw['header'], 'rkaf_header': fw['rkaf']['header'],
           'parts': fw['rkaf']['parts']}
    with open(os.path.join(a.dir, 'manifest.json'), 'w', newline='\n') as f:
        json.dump(man, f, indent=1)
        f.write('\n')
    print("unpacked %s (%s) to %s" % (a.bin, u['version'], a.dir))


def _load_dir(d):
    def get(name):
        with open(os.path.join(d, name), 'rb') as f:
            return f.read()
    with open(os.path.join(d, 'manifest.json')) as f:
        man = json.load(f)
    files = {fn: get(fn) for _n, fn, _s, _a in man['parts'] if fn != 'SELF'}
    fw = {'header': man['rkfw_header'], 'loader': get('loader.bin'),
          'rkaf': {'header': man['rkaf_header'], 'parts': man['parts'], 'files': files}}
    u = {'magic_ver': man['magic_ver'], 'version': man['version'],
         'build_date': man['build_date'], 'reserved': man['reserved'],
         'files': [(n, t, b'' if n == 'update.img' else get(n))
                   for n, t in zip(UP_NAMES, man['types'])],
         'ext': (man['ext'][0], man['ext'][1], man['ext'][2], get(man['ext'][2]))
         if man['ext'] else None}
    return u, fw


def _write(path, b):
    with open(path + '.tmp', 'wb') as f:
        f.write(b)
    os.replace(path + '.tmp', path)
    print("wrote %s: %d bytes, md5 %s" % (path, len(b), hashlib.md5(b).hexdigest()))


def pack(a):
    u, fw = _load_dir(a.dir)
    _write(a.out, build_bin(u, fw))


def check(a):
    b, u, fw = parse(a.bin)
    same = build_bin(u, fw) == b
    print("%s: %s" % (a.bin, "packs back byte for byte" if same else "DIFFERS when packed back"))
    sys.exit(0 if same else 1)


def mcu_version(img):
    """the version in an MCU image's USB product string (UTF-16:
    stm32f103xe-<build time>-<commit>), None without one"""
    for b in (img, img[1:]):
        m = re.search(r'(?:stm|at|gd)32[a-z0-9]+-([0-9a-zA-Z]+-[0-9a-zA-Z]+)',
                      b.decode('utf-16le', 'replace'))
        if m:
            return m.group(1)
    return None


def check_mcus(u):
    """The printer's updater flashes the MCUs first, reads each one's product
    string back and compares it with MCU_DESC. A mismatch stops the update
    before the SoC is written, and a head running a build without a version
    (all zeros) is then left as it is: not put back to the old firmware."""
    files = {n: d for n, _t, d in u['files']}
    if u['ext']:
        files[u['ext'][2]] = u['ext'][3]
    want = files['MCU_DESC'].split(b'\n')[0].decode().strip()
    bad = ["%s has %s" % (n, mcu_version(d) or "no version") for n, d in files.items()
           if n.endswith('.bin') and mcu_version(d) != want]
    if bad:
        sys.exit("u1bin: MCU_DESC says %s, but %s: the printer would stop "
                 "the update half way" % (want, ", ".join(bad)))


def build(a):
    _b, u, fw = parse(a.stock)
    stock_version = u['version']
    r = fw['rkaf']
    for s in a.set or []:
        name, _, path = s.partition('=')
        with open(path, 'rb') as f:
            data = f.read()
        if name in r['files']:
            r['files'][name] = data
            if name == 'MiniLoaderAll.bin':
                fw['loader'] = data
        elif name in UP_NAMES[1:]:
            u['files'] = [(n, t, data if n == name else d) for n, t, d in u['files']]
        elif u['ext'] and name == u['ext'][2]:
            u['ext'] = u['ext'][:3] + (data,)
        else:
            sys.exit("u1bin: no file %s in %s (have: %s)" % (
                name, a.stock, ", ".join(list(r['files']) + UP_NAMES[1:]
                                         + ([u['ext'][2]] if u['ext'] else []))))
        print("  %s <- %s (%d bytes)" % (name, path, len(data)))
    if a.no_gd32:
        # A printer with the GD32H757 main board refuses a file without that
        # board's firmware before it writes anything (systemUpgrade.sh)
        if u['ext'] and u['ext'][2] == 'gd32h757.bin':
            u['ext'] = None
            print("  gd32h757.bin left out")
    if not a.skip_mcu_check:
        check_mcus(u)
    if len(a.version.encode()) > 24:
        sys.exit("u1bin: the version holds 24 bytes")
    u['version'] = a.version
    if a.date:
        if len(a.date) != 14 or not a.date.isdigit():
            sys.exit("u1bin: the date is YYYYMMDDhhmmss")
        u['build_date'] = a.date
    print("version %s (from stock %s), built %s" % (u['version'], stock_version, u['build_date']))
    _write(a.out, build_bin(u, fw))


def main():
    ap = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    sub = ap.add_subparsers(dest='cmd', required=True)
    p = sub.add_parser('info')
    p.add_argument('bin')
    p = sub.add_parser('unpack')
    p.add_argument('bin')
    p.add_argument('dir')
    p = sub.add_parser('pack')
    p.add_argument('dir')
    p.add_argument('out')
    p = sub.add_parser('check')
    p.add_argument('bin')
    p = sub.add_parser('build')
    p.add_argument('--stock', required=True, help="a stock U1 .bin (loader, U-Boot, MCU firmware)")
    p.add_argument('-o', '--out', required=True)
    p.add_argument('--version', required=True)
    p.add_argument('--date', help="YYYYMMDDhhmmss (default: the stock file's)")
    p.add_argument('--skip-mcu-check', action='store_true',
                   help="build even if the MCU images don't match MCU_DESC (tests)")
    p.add_argument('--no-gd32', action='store_true',
                   help="leave gd32h757.bin out: for a system that doesn't support that main "
                        "board (Kiln OS), whose printers then refuse the file")
    p.add_argument('--set', action='append', metavar='NAME=FILE')
    a = ap.parse_args()
    {'info': info, 'unpack': unpack, 'pack': pack, 'check': check, 'build': build}[a.cmd](a)


if __name__ == '__main__':
    main()
