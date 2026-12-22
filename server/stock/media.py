#!/usr/bin/env python3
"""The stock host's removable media, for the sim's Peripherals card.

A small HTTP service next to standin.py (the page reaches it through the dev
server's /stock-media/ proxy). It keeps a library of USB sticks in
STOCK_DIR/media/sticks/ (raw disk images: MBR + one FAT32 partition, as
usb.sh make makes them), adds files to them (uploaded from the page, or
taken from a build tree), and plugs one into the running host board or pulls
it out with usb.sh. A stick that is plugged in is never written here: the
guest has its FAT mounted.

  GET    /media                          the library, the plugged-in stick, the builds,
                                         the stick types
  POST   /sticks                         {"name": N, "type": T, "size_mb": 4096}: a new
                                         stick of type T (default empty), with its files
  DELETE /sticks/N                       remove a stick from the library
  POST   /sticks/N/reset                 put stick N back in its clean state: what was
                                         written to it since (by the printer, an
                                         installer, the page) is gone
  POST   /sticks/N/clean                 stick N as it is now becomes its clean state
  PUT    /sticks/N/files/F               the request body becomes file F on stick N
  POST   /sticks/N/files/F?build=B       copy build B onto stick N as F
  DELETE /sticks/N/files/F               remove file or folder F from stick N
  POST   /insert                         {"name": N, "ro": false}: plug stick N in
  POST   /eject                          pull the stick out

Builds: files offered without an upload, from KS_STOCK_BUILDS (colon-separated
paths; default the kiln-os-t1 tree's T1update.zip) when they exist, plus
KILN-NO-BACKUP.txt (empty: the Kiln OS USB installer then makes no backup).

Stick types (TYPES): an empty stick, and the Kiln OS USB installer's two:
T1update.zip alone (a backup of the whole eMMC and the settings to the stick:
16 GB) or with KILN-NO-BACKUP.txt (the settings only: 4 GB). Made from the
build there is now. A stick's clean state is a copy of it as it was made
(media/sticks/.clean/, sparse), and its type in media/sticks/.meta/.

Names: letters, digits, '.', '_', '-' and spaces, at most 64; no path parts.
Listens on 127.0.0.1:KS_STOCK_MEDIA (7381). Needs mtools and sfdisk.

This file may be distributed under the terms of the GNU GPLv3 license.
"""

import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

D = os.environ.get("STOCK_DIR") or sys.exit("set STOCK_DIR")
HERE = os.path.dirname(os.path.realpath(__file__))
USB_SH = os.path.join(HERE, "usb.sh")
LIB = os.path.join(D, "media", "sticks")
TMP = os.path.join(D, "media", "tmp")
STICK_JSON = os.path.join(D, "stick.json")
PORT = int(os.environ.get("KS_STOCK_MEDIA", "7381"))
DEFAULT_BUILDS = "/data/dev/kiln-os-t1/buildroot/output-flsunt1-image/out/T1update.zip"
BUILDS = [p for p in os.environ.get("KS_STOCK_BUILDS", DEFAULT_BUILDS).split(":") if p]
EMPTY_BUILDS = ("KILN-NO-BACKUP.txt",)
NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._ -]{0,63}$")
PART = "@@1M"  # usb.sh make: the FAT32 partition starts at 1 MiB
SIZES_MB = (64, 256, 1024, 4096, 8192, 16384)
CLEAN = os.path.join(LIB, ".clean")
META = os.path.join(LIB, ".meta")
# a type's files: (name on the stick, the build's name; None: an empty file)
TYPES = [
    {"id": "empty", "label": "Empty", "size_mb": 4096, "files": [],
     "note": "An empty FAT32 stick (MBR, one partition), as a computer formats one"},
    {"id": "kiln-full", "label": "Kiln OS install, full backup", "size_mb": 16384,
     "files": [("T1update.zip", "T1update.zip")],
     "note": "T1update.zip: the installer backs up the whole eMMC and the settings to the stick "
             "(about an hour on a T1), then installs Kiln OS"},
    {"id": "kiln-settings", "label": "Kiln OS install, settings backup only", "size_mb": 4096,
     "files": [("T1update.zip", "T1update.zip"), ("KILN-NO-BACKUP.txt", None)],
     "note": "T1update.zip and KILN-NO-BACKUP.txt: the installer saves only the settings and files "
             "(printer.cfg, Moonraker's database, G-code, add-ons, Wi-Fi), then installs Kiln OS"},
]
# one change at a time: mtools on an image, usb.sh on the monitor
LOCK = threading.Lock()


class Fail(Exception):
    def __init__(self, status, msg):
        super().__init__(msg)
        self.status = status


def name_ok(n):
    if not n or not NAME.match(n) or n in (".", "..") or n.endswith(" "):
        raise Fail(400, "bad name %r: letters, digits, '.', '_', '-' and spaces, at most 64" % n)
    return n


def stick_path(n):
    return os.path.join(LIB, name_ok(n) + ".img")


def run(*cmd, **kw):
    r = subprocess.run(cmd, capture_output=True, text=True, **kw)
    if r.returncode:
        raise Fail(500, (r.stderr or r.stdout).strip() or "%s failed" % cmd[0])
    return r.stdout


def plugged():
    try:
        with open(STICK_JSON) as f:
            j = json.load(f)
    except (OSError, ValueError):
        return None
    img = os.path.realpath(j.get("image", ""))
    lib = os.path.realpath(LIB) + os.sep
    name = os.path.basename(img)[:-4] if img.startswith(lib) and img.endswith(".img") else None
    return {"name": name, "image": img, "ro": j.get("ro") == "on"}


def stick_info(n):
    img = stick_path(n)
    st = os.stat(img)
    files = []
    free = None
    try:
        out = run("mdir", "-i", img + PART, "-a", "::/")
    except Fail:
        out = ""
    # "NAME     EXT      size date  time  long name" (or <DIR>), then totals
    row = re.compile(r"^(\S+)\s+(\S*?)\s+(<DIR>|\d+)\s+\d{4}-\d\d-\d\d\s+\d+:\d\d\s*(.*)$")
    for line in out.splitlines():
        m = row.match(line)
        if m:
            short = m.group(1) + ("." + m.group(2) if m.group(2) else "")
            files.append({"name": m.group(4).strip() or short,
                          "size": None if m.group(3) == "<DIR>" else int(m.group(3))})
            continue
        m = re.search(r"^\s+([\d ]+) bytes free", line)
        if m:
            free = int(m.group(1).replace(" ", ""))
    meta = read_meta(n)
    return {"name": n, "size": st.st_size, "mtime": int(st.st_mtime), "files": files, "free": free,
            "type": meta.get("type"), "made": meta.get("made"), "build": meta.get("build"),
            "clean": os.path.exists(clean_path(n))}


def clean_path(n):
    return os.path.join(CLEAN, name_ok(n) + ".img")


def read_meta(n):
    try:
        with open(os.path.join(META, name_ok(n) + ".json")) as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


def write_meta(n, meta):
    os.makedirs(META, exist_ok=True)
    with open(os.path.join(META, name_ok(n) + ".json"), "w") as f:
        json.dump(meta, f)


def sparse_copy(src, dst):
    """src to dst, holes kept (a 16 GB stick with 80 MB on it copies 80 MB)."""
    tmp = dst + ".part"
    run("cp", "--sparse=always", src, tmp)
    os.replace(tmp, dst)


def types():
    have = {b["name"] for b in builds()}
    return [{"id": t["id"], "label": t["label"], "size_mb": t["size_mb"], "note": t["note"],
             "files": [f for f, _ in t["files"]],
             "missing": [b for _, b in t["files"] if b and b not in have]}
            for t in TYPES]


def builds():
    out = [{"name": os.path.basename(p), "id": str(i), "size": os.path.getsize(p),
            "mtime": int(os.path.getmtime(p))}
           for i, p in enumerate(BUILDS) if os.path.isfile(p)]
    out += [{"name": n, "id": n, "size": 0, "mtime": 0} for n in EMPTY_BUILDS]
    return out


def library():
    os.makedirs(LIB, exist_ok=True)
    names = sorted(f[:-4] for f in os.listdir(LIB) if f.endswith(".img") and NAME.match(f[:-4]))
    return {"sticks": [stick_info(n) for n in names], "plugged": plugged(),
            "builds": builds(), "sizes_mb": SIZES_MB, "types": types(),
            "board": os.path.exists(os.path.join(D, "monitor.sock"))}


def not_plugged(n):
    p = plugged()
    if p and p["name"] == n:
        raise Fail(409, "%s is plugged in: eject it first" % n)


def new_stick(n, size_mb, type_id="empty"):
    img = stick_path(n)
    t = next((t for t in TYPES if t["id"] == type_id), None)
    if t is None:
        raise Fail(400, "no stick type %s" % type_id)
    size_mb = size_mb or t["size_mb"]
    if size_mb not in SIZES_MB:
        raise Fail(400, "size_mb: one of %s" % (SIZES_MB,))
    if os.path.exists(img):
        raise Fail(409, "%s exists" % n)
    by_name = {b["name"]: b for b in builds()}
    missing = [b for _, b in t["files"] if b and b not in by_name]
    if missing:
        raise Fail(409, "no %s to put on it (KS_STOCK_BUILDS)" % ", ".join(missing))
    os.makedirs(LIB, exist_ok=True)
    try:
        run(USB_SH, "make", img, str(size_mb), env=dict(os.environ, STOCK_DIR=D))
        used = {}
        for fn, b in t["files"]:
            if b is None:
                with tempfile.NamedTemporaryFile(dir=tmpdir()) as e:
                    run("mcopy", "-o", "-i", img + PART, e.name, "::/" + fn)
            else:
                src = build_source(by_name[b]["id"])
                run("mcopy", "-o", "-i", img + PART, src, "::/" + fn)
                used[fn] = {"build": src, "mtime": int(os.path.getmtime(src))}
        os.makedirs(CLEAN, exist_ok=True)
        sparse_copy(img, clean_path(n))
        write_meta(n, {"type": t["id"], "made": int(time.time()), "build": used})
    except Fail:
        for f in (img, clean_path(n)):
            if os.path.exists(f):
                os.unlink(f)
        raise


def reset_stick(n):
    img, clean = stick_path(n), clean_path(n)
    not_plugged(n)
    if not os.path.exists(clean):
        raise Fail(409, "%s has no clean state: save one first" % n)
    sparse_copy(clean, img)


def save_clean(n):
    img = stick_path(n)
    if not os.path.exists(img):
        raise Fail(404, "no stick %s" % n)
    not_plugged(n)
    os.makedirs(CLEAN, exist_ok=True)
    sparse_copy(img, clean_path(n))


def tmpdir():
    os.makedirs(TMP, exist_ok=True)
    return TMP


def put_file(n, fn, src):
    img = stick_path(n)
    name_ok(fn)
    if not os.path.exists(img):
        raise Fail(404, "no stick %s" % n)
    not_plugged(n)
    run("mcopy", "-o", "-i", img + PART, src, "::/" + fn)


def build_source(bid):
    for b in builds():
        if b["id"] == bid:
            if bid in EMPTY_BUILDS:
                return None
            return BUILDS[int(bid)]
    raise Fail(404, "no build %s" % bid)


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

    def route(self):
        u = urllib.parse.urlsplit(self.path)
        parts = [urllib.parse.unquote(p) for p in u.path.strip("/").split("/") if p]
        query = urllib.parse.parse_qs(u.query)
        return parts, query

    def handle_any(self, method):
        try:
            parts, query = self.route()
            self.reply(200, self.dispatch(method, parts, query))
        except Fail as e:
            self.reply(e.status, {"error": str(e)})
        except Exception as e:  # noqa: BLE001 - the page shows it
            self.reply(500, {"error": "%s: %s" % (type(e).__name__, e)})

    def dispatch(self, method, parts, query):
        if method == "GET" and parts == ["media"]:
            return library()
        if method == "POST" and parts == ["sticks"]:
            j = self.body_json()
            with LOCK:
                new_stick(str(j.get("name", "")), int(j.get("size_mb") or 0),
                          str(j.get("type") or "empty"))
            return library()
        if len(parts) == 2 and parts[0] == "sticks" and method == "DELETE":
            with LOCK:
                img = stick_path(parts[1])
                not_plugged(parts[1])
                if not os.path.exists(img):
                    raise Fail(404, "no stick %s" % parts[1])
                os.unlink(img)
                for f in (clean_path(parts[1]), os.path.join(META, parts[1] + ".json")):
                    if os.path.exists(f):
                        os.unlink(f)
            return library()
        if len(parts) == 3 and parts[0] == "sticks" and method == "POST" and parts[2] in ("reset", "clean"):
            with LOCK:
                (reset_stick if parts[2] == "reset" else save_clean)(parts[1])
            return library()
        if len(parts) == 4 and parts[0] == "sticks" and parts[2] == "files":
            n, fn = parts[1], parts[3]
            if method == "PUT":
                self.upload(n, fn)
                return library()
            if method == "POST":
                bid = (query.get("build") or [""])[0]
                with LOCK:
                    src = build_source(bid)
                    if src is None:
                        with tempfile.NamedTemporaryFile(dir=self.tmpdir()) as t:
                            put_file(n, fn, t.name)
                    else:
                        put_file(n, fn, src)
                return library()
            if method == "DELETE":
                with LOCK:
                    img = stick_path(n)
                    name_ok(fn)
                    not_plugged(n)
                    try:
                        run("mdel", "-i", img + PART, "::/" + fn)
                    except Fail:  # a folder (the Kiln installer leaves one)
                        run("mdeltree", "-i", img + PART, "::/" + fn)
                return library()
        if method == "POST" and parts == ["insert"]:
            j = self.body_json()
            with LOCK:
                img = stick_path(str(j.get("name", "")))
                if not os.path.exists(img):
                    raise Fail(404, "no stick %s" % j.get("name"))
                if plugged():
                    raise Fail(409, "a stick is plugged in: eject it first")
                if not os.path.exists(os.path.join(D, "monitor.sock")):
                    raise Fail(409, "the host board isn't running")
                args = [USB_SH, "insert", img] + (["ro"] if j.get("ro") else [])
                run(*args, env=dict(os.environ, STOCK_DIR=D))
            return library()
        if method == "POST" and parts == ["eject"]:
            with LOCK:
                if plugged():
                    run(USB_SH, "eject", env=dict(os.environ, STOCK_DIR=D))
            return library()
        raise Fail(404, "no such call")

    def tmpdir(self):
        os.makedirs(TMP, exist_ok=True)
        return TMP

    def upload(self, n, fn):
        name_ok(fn)
        img = stick_path(n)
        if not os.path.exists(img):
            raise Fail(404, "no stick %s" % n)
        length = int(self.headers.get("Content-Length") or -1)
        if length < 0:
            raise Fail(411, "Content-Length needed")
        if length > os.path.getsize(img):
            raise Fail(413, "bigger than the stick")
        with tempfile.NamedTemporaryFile(dir=self.tmpdir()) as t:
            left = length
            while left:
                c = self.rfile.read(min(left, 1 << 20))
                if not c:
                    raise Fail(400, "upload cut short")
                t.write(c)
                left -= len(c)
            t.flush()
            with LOCK:
                put_file(n, fn, t.name)

    def do_GET(self):
        self.handle_any("GET")

    def do_POST(self):
        self.handle_any("POST")

    def do_PUT(self):
        self.handle_any("PUT")

    def do_DELETE(self):
        self.handle_any("DELETE")


def main():
    os.makedirs(LIB, exist_ok=True)
    shutil.rmtree(TMP, ignore_errors=True)
    srv = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    sys.stderr.write("media: %s on 127.0.0.1:%d\n" % (LIB, PORT))
    srv.serve_forever()


if __name__ == "__main__":
    main()
