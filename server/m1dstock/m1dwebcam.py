# SPDX-License-Identifier: GPL-3.0-or-later
# Kiln simulator: what the emulated M1D's webcam sees, drawn from where the
# boards' motors are (kiln_m1d.py's GET /state): the bed, the gantry with
# both heads and the nozzle docks. A sketch, enough to see it move.
import time
import cv2, numpy as np

BED = (360.0, 300.0)
COLORS = [(60, 60, 230), (60, 160, 250), (60, 220, 240), (90, 200, 90), (220, 170, 60), (210, 90, 160), (230, 230, 230)]


def draw(state, w, h):
    img = np.zeros((h, w, 3), np.uint8)
    img[:] = (38, 34, 32)
    p = state.get('pos') or {}

    def at(x, y, z):
        # a camera above the front, looking back and down
        cx, cy, cz = x - 180.0, y + 330.0, 330.0 - z
        yaw = 0.62
        fwd, up = cy * np.cos(yaw) + cz * np.sin(yaw), cy * np.sin(yaw) - cz * np.cos(yaw)
        f = w * 0.85
        return int(w / 2 + f * cx / fwd), int(h * 0.55 - f * up / fwd)

    def box(x, y, z, sx, sy, sz, color):
        q = [at(x + a * sx, y + b * sy, z + c * sz) for c in (0, 1) for a, b in ((-.5, -.5), (.5, -.5), (.5, .5), (-.5, .5))]
        for i, k in (((3, 2, 6, 7), .55), ((0, 1, 5, 4), .8), ((4, 5, 6, 7), 1.0)):
            cv2.fillConvexPoly(img, np.array([q[n] for n in i]), [int(c * k) for c in color], cv2.LINE_AA)
    box(BED[0] / 2, BED[1] / 2, -8, BED[0], BED[1], 8, (70, 72, 78))
    for i in range(0, 361, 60):
        cv2.line(img, at(i, 0, 0), at(i, BED[1], 0), (92, 94, 100), 1, cv2.LINE_AA)
    for i in range(0, 301, 60):
        cv2.line(img, at(0, i, 0), at(BED[0], i, 0), (92, 94, 100), 1, cv2.LINE_AA)
    if len(p) >= 13:
        z, y = (p['z'] + p['z1'] + p['z2'] + p['z3']) / 4, p['y']
        for i, dock in enumerate(state['docked']):
            box(55.5 + 42 * i, 385, z + 20, 34, 20, 40, COLORS[i + 1] if dock else (50, 50, 52))
        box(180, y + 30, z + 40, 460, 16, 22, (120, 118, 116))
        head = state.get('head')
        for x, up, c in ((p['x'], p['lift'] + 2.6, COLORS[0]), (p['x1'], 0, COLORS[head] if head else (110, 110, 110))):
            box(x, y, z + up + 12, 44, 40, 62, (60, 58, 56))
            box(x, y, z + up, 8, 8, 12, c)
    cv2.putText(img, time.strftime('%Y-%m-%d %H:%M:%S'), (12, h - 14), cv2.FONT_HERSHEY_SIMPLEX, h / 900, (220, 220, 220), 1, cv2.LINE_AA)
    return img
