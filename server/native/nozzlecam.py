#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
# Kiln simulator: the emulated Sovol M1D's nozzle camera, the USB one that
# looks up at a nozzle held over it (05a3:9230, 1280x720 MJPEG).
#
# Its picture is the printer's own: the photo its calibration took of that
# nozzle (nozzle_<n>.jpg, from its backup), moved to where the emulated
# nozzle is (kiln_m1d.py's state: how far it is from the camera's middle).
# The nozzle's place in the photo is what the calibration measured there
# (A_fit_center in the photo's mm_per_px_calib_result, or where that failed
# the neural net's center). Nothing over the camera: a dark picture.
#
# m1dbin/ffmpeg takes the frames in place of a V4L2 device, and
# m1dbin/udevadm names the camera's USB ids; the camera's /dev/video0 is
# there while it is plugged in.
#
# nozzlecam.py DEV_DIR PHOTOS_DIR PORT WORLD_PORT STATE_FILE
#   GET /camera      its state; POST /camera {"plugged": false},
#                    {"photos": "NAME"} (a folder in PHOTOS_DIR)
#   GET /nozzle.jpg, /nozzle.mjpeg (frames one after another, 30 a second)
#
# This file may be distributed under the terms of the GNU GPLv3 license.
import json, os, sys, threading, time, urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import cv2
import numpy as np

W, H, FPS = 1280, 720, 30
# a mm of the head in the picture (a real M1D's: X+ and Y+ move the nozzle
# left and up)
PX_MM_X, PX_MM_Y = -92.55, -90.28


class Camera:
    def __init__(self, dev, photos, world, keep):
        self.dev = os.path.join(dev, 'video0')
        self.photos, self.world, self.keep = photos, world, keep
        self.lock = threading.Lock()
        self.plugged, self.set_name = True, 'printer'
        self.cache = {}         # tool: (photo, x, y)
        self.last = (None, b'')
        try:
            with open(keep) as f:
                k = json.load(f)
            self.plugged, self.set_name = bool(k['plugged']), str(k['photos'])
        except (OSError, ValueError, KeyError):
            pass
        self.plug()

    def plug(self):
        if self.plugged:
            open(self.dev, 'w').close()
        elif os.path.exists(self.dev):
            os.remove(self.dev)

    def sets(self):
        return sorted(d for d in os.listdir(self.photos)
                      if os.path.isdir(os.path.join(self.photos, d)))

    def change(self, msg):
        with self.lock:
            if 'photos' in msg:
                if msg['photos'] not in self.sets():
                    raise ValueError("photos: one of %s" % ', '.join(self.sets()))
                self.set_name, self.cache, self.last = msg['photos'], {}, (None, b'')
            if 'plugged' in msg:
                self.plugged = bool(msg['plugged'])
                self.plug()
            with open(self.keep, 'w') as f:
                json.dump({'plugged': self.plugged, 'photos': self.set_name}, f)

    def state(self):
        return {'plugged': self.plugged, 'photos': self.set_name, 'sets': self.sets(),
                'view': self.view()}

    def view(self):
        # {"tool", "dx", "dy"}: the nozzle in view, mm from the middle; or None
        with urllib.request.urlopen(self.world, timeout=5) as r:
            return json.load(r)['camera']

    def center(self, d, tool):
        # the nozzle in its photo: as the edges matched, or (a calibration
        # that failed there) as the neural net found it
        name = 'mm_per_px_calib_result%s.json' % ('_%d' % tool if tool else '')
        ai = 'mm_per_px_calib_result_%d_ai.json' % tool
        for name, get in ((name, lambda j: j['A_fit_center']),
                          (ai, lambda j: j['ti_base']['nozzle_center'])):
            try:
                with open(os.path.join(d, name)) as f:
                    x, y = get(json.load(f))
                return float(x), float(y)
            except (OSError, ValueError, KeyError, TypeError):
                pass
        return None

    def photo(self, tool):
        if tool not in self.cache:
            d = os.path.join(self.photos, self.set_name)
            img = cv2.imread(os.path.join(d, 'nozzle_%d.jpg' % tool))
            at = self.center(d, tool)
            if at is None:
                img = None
            if img is None or img.shape[:2] != (H, W):
                sys.stderr.write("nozzlecam: no photo of T%d in %s\n" % (tool, d))
                img, at = drawn(), (W / 2, H / 2)
            x, y = at
            self.cache[tool] = (img, x, y)
        return self.cache[tool]

    def frame(self):
        v = self.view()
        key = v and (v['tool'], round(v['dx'], 4), round(v['dy'], 4))
        with self.lock:
            if self.last[1] and self.last[0] == key:
                return self.last[1]
            if key is None:
                img = np.zeros((H, W, 3), np.uint8)
            else:
                img, x, y = self.photo(key[0])
                m = np.float32([[1, 0, W / 2 + PX_MM_X * key[1] - x],
                                [0, 1, H / 2 + PX_MM_Y * key[2] - y]])
                img = cv2.warpAffine(img, m, (W, H), flags=cv2.INTER_LINEAR)
            jpg = cv2.imencode('.jpg', img, [cv2.IMWRITE_JPEG_QUALITY, 95])[1].tobytes()
            self.last = (key, jpg)
            return jpg


def drawn():
    # a printer with no photo of the nozzle: its bright ring on black
    img = np.zeros((H, W, 3), np.uint8)
    cv2.circle(img, (W // 2, H // 2), 32, (232, 232, 232), 28, cv2.LINE_AA)
    return img


def main():
    dev, photos, port, world, keep = sys.argv[1:6]
    cam = Camera(dev, photos, 'http://127.0.0.1:%s/state' % world, keep)

    class Handler(BaseHTTPRequestHandler):
        def reply(self, code, body, kind='application/json'):
            if kind == 'application/json':
                body = json.dumps(body).encode()
            self.send_response(code)
            self.send_header('Content-Type', kind)
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            try:
                if self.path == '/camera':
                    self.reply(200, cam.state())
                elif not self.path.startswith('/nozzle.'):
                    self.reply(404, {'error': 'GET /camera, /nozzle.jpg or /nozzle.mjpeg'})
                elif not cam.plugged:
                    self.reply(503, {'error': 'the camera is unplugged'})
                elif self.path == '/nozzle.jpg':
                    self.reply(200, cam.frame(), 'image/jpeg')
                else:
                    self.stream()
            except OSError as e:
                if not isinstance(e, (BrokenPipeError, ConnectionResetError)):
                    self.reply(502, {'error': "the printer's world: %s" % e})

        def stream(self):
            self.send_response(200)
            self.send_header('Content-Type', 'video/x-motion-jpeg')
            self.end_headers()
            due = time.monotonic()
            while cam.plugged:
                self.wfile.write(cam.frame())
                due = max(due + 1 / FPS, time.monotonic() - 1)
                time.sleep(max(0, due - time.monotonic()))

        def do_POST(self):
            try:
                n = int(self.headers.get('Content-Length') or 0)
                cam.change(json.loads(self.rfile.read(n) or b'{}'))
                self.reply(200, cam.state())
            except (ValueError, TypeError) as e:
                self.reply(400, {'error': str(e)})
            except OSError as e:
                self.reply(502, {'error': str(e)})

        def log_message(self, *args):
            pass

    ThreadingHTTPServer.daemon_threads = True
    ThreadingHTTPServer(('127.0.0.1', int(port)), Handler).serve_forever()


if __name__ == '__main__':
    main()
