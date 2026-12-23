#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
# PAXX's Extended Firmware (paxx12-snapmaker-u1/SnapmakerU1-Extended-
# Firmware) over a copy of Snapmaker's u1-klipper, as its image build
# lays its overlays over the stock root: each overlay's patches, overlay
# by overlay and file by file in name order, those that change klippy
# (/home/lava/klipper/) or the printer's config (printer.cfg, fluidd.cfg
# in origin_printer_data/config/: lava/ here). As create_firmware.sh does,
# each overlay in turn: its pre-scripts (only their dos2unix of klippy's
# files matters here: the stock files are CRLF, the patches LF), its
# patches, then its root/ (klippy's files from it: the RFID patch's NDEF
# parser, AFC-lite, SpoolLink). What PAXX changes elsewhere (Moonraker,
# the OpenRFID daemon, nginx, the system) isn't the sim's.
#
# PAXX builds on a newer stock release than the emulated boards run (its
# vars.mk FIRMWARE_VERSION): a patch file that doesn't fit this klipper
# (a dry run of each of its files fails) is left out whole and named.
#
# usage: paxx_apply.py <PAXX checkout> <u1-klipper copy>
import os
import re
import shutil
import subprocess
import sys

paxx, tree = sys.argv[1], sys.argv[2]
ov = os.path.join(paxx, 'overlays', 'firmware-extended')
# the toolhead MCU simulator's klipper patches build PAXX's own simulator:
# the page has its emulated heads
SKIP = ('41-feature-toolhead-mcu-simulator',)


def target(sub, path):
    '''A patched file's place in the u1-klipper tree, or None: as PAXX's
    create_firmware.sh patches, -p1 in the root's folder that the patch
    file's own folder under patches/ names'''
    p = os.path.normpath(os.path.join(sub, path.split('/', 1)[1]))
    if p.startswith('home/lava/klipper/'):
        return p[len('home/lava/klipper/'):]
    name = os.path.basename(p)
    if name in ('printer.cfg', 'fluidd.cfg'):
        return os.path.join('lava', name)
    return None


def chunks(text):
    '''A patch's files: (the new file's path, its hunks as a patch)'''
    parts = re.split(r'(?m)^(?=diff |--- )', text)
    cur, out = [], []
    for part in parts:
        if part.startswith('diff '):
            continue
        if part.startswith('--- '):
            if cur:
                out.append(cur)
            cur = [part]
        elif cur:
            cur.append(part)
    if cur:
        out.append(cur)
    for c in out:
        body = ''.join(c)
        m = re.search(r'(?m)^\+\+\+ (\S+)', body)
        if m:
            yield m.group(1), body


def lf(tree, d):
    '''An overlay's pre-scripts' dos2unix of klippy's files'''
    sdir = os.path.join(ov, d, 'pre-scripts')
    if not os.path.isdir(sdir):
        return
    for f in sorted(os.listdir(sdir)):
        with open(os.path.join(sdir, f)) as fh:
            text = fh.read()
        if 'dos2unix' not in text:
            continue
        for rel in re.findall(r'/home/lava/klipper/(\S+?\.py)\b', text):
            dest = os.path.join(tree, rel)
            if os.path.exists(dest):
                with open(dest, 'rb') as fh:
                    data = fh.read()
                with open(dest, 'wb') as fh:
                    fh.write(data.replace(b'\r\n', b'\n'))


def root(tree, d):
    '''An overlay's own klippy files (root/home/lava/klipper/), over the tree'''
    src = os.path.join(ov, d, 'root', 'home', 'lava', 'klipper')
    n = 0
    for r, _, fs in os.walk(src):
        for f in fs:
            rel = os.path.relpath(os.path.join(r, f), src)
            os.makedirs(os.path.dirname(os.path.join(tree, rel)), exist_ok=True)
            shutil.copy(os.path.join(r, f), os.path.join(tree, rel))
            n += 1
    if n:
        print('paxx: %s: %d klippy file%s from its root/' % (d, n, '' if n == 1 else 's'))


applied = skipped = 0
left_out = []
for d in sorted(os.listdir(ov)):
    if d in SKIP:
        continue
    lf(tree, d)
    pdir = os.path.join(ov, d, 'patches')
    if not os.path.isdir(pdir):
        root(tree, d)
        continue
    files = sorted(os.path.join(r, f) for r, _, fs in os.walk(pdir) for f in fs if f.endswith('.patch'))
    # create_firmware.sh's order: find | sort, by path under patches/
    for pf in sorted(files, key=lambda p: os.path.relpath(p, pdir)):
        sub = os.path.dirname(os.path.relpath(pf, pdir))
        with open(pf) as fh:
            text = fh.read()
        todo = []
        for path, body in chunks(text):
            t = target(sub, path)
            if not t:
                skipped += 1
                continue
            dest = os.path.join(tree, t)
            if not os.path.exists(dest):
                print('paxx: %s/%s: %s not in this klipper, skipped' % (d, os.path.basename(pf), t))
                skipped += 1
                continue
            todo.append((t, dest, body))
        fits = all(subprocess.run(['patch', '--dry-run', '-s', '-F', '0', dest], input=body, text=True,
                                  capture_output=True).returncode == 0 for t, dest, body in todo)
        if not fits:
            left_out.append('%s/%s' % (d, os.path.basename(pf)))
            continue
        for t, dest, body in todo:
            r = subprocess.run(['patch', '-s', '-F', '0', '--no-backup-if-mismatch', dest], input=body, text=True,
                               capture_output=True)
            if r.returncode:
                sys.exit('paxx: %s/%s on %s failed:\n%s' % (d, os.path.basename(pf), t, r.stdout + r.stderr))
            applied += 1
    root(tree, d)
print('paxx: %d file patches applied, %d elsewhere (not klippy or its config)' % (applied, skipped))
for n in left_out:
    print('paxx: left out (made for a newer stock klippy): %s' % n)
