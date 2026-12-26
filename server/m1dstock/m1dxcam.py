# SPDX-License-Identifier: GPL-3.0-or-later
# Kiln simulator: what the emulated M1D's toolhead cameras see. Sovol's X
# calibration (_AUTO_CALC_X_ROT) drives each head along a white strip at the
# back of the bed: a round target at each end, 100 mm apart, and a
# chessboard of 1 mm squares half way. The strip is drawn as a plane and
# taken through the camera's perspective, from where the head's motors have
# it (kiln_m1d.py's GET /state).
import cv2, numpy as np

W, H = 1600, 1200
PX = 40                             # the drawing's pixels per mm
LEFT, TOP = 16.0, 6.0               # of the first target's center, mm
STRIP = (132.0, 18.0)               # the drawing, mm
AT = {'cam1': (131.0, 310.0), 'cam2': (131.0, 310.0)}   # the head over the first target
FOCUS_Z = 5.0
# the chessboard's corners in the picture with the head over its middle: mm
# from the middle, and where a real camera has them, about
BOARD = np.float32([(-5, -3), (4, -3), (-4, 3), (5, 3)])
SEEN = {'cam1': np.float32([(262, 376), (1073, 375), (260, 711), (1254, 711)]),
        'cam2': np.float32([(290, 433), (1093, 433), (288, 767), (1275, 767)])}
_strip = None


def _draw():
    img = np.full((int(STRIP[1] * PX), int(STRIP[0] * PX)), 92, np.uint8)
    s = 16

    def p(x, y):
        return int((x + LEFT) * PX * s), int((y + TOP) * PX * s)
    kw = dict(lineType=cv2.LINE_AA, shift=4)

    def plate(grow, c):
        r = 0.9 + grow
        x0, y0, x1, y1 = -3.7 - grow, -3.9 - grow, 103.7 + grow, 4.6 + grow
        for cx in (x0 + r, x1 - r):
            for cy in (y0 + r, y1 - r):
                cv2.circle(img, p(cx, cy), int(r * PX * s), c, -1, **kw)
        cv2.rectangle(img, p(x0 + r, y0), p(x1 - r, y1), c, -1, **kw)
        cv2.rectangle(img, p(x0, y0 + r), p(x1, y1 - r), c, -1, **kw)
    plate(0.35, 105)
    plate(0.0, 178)
    for x in (0.0, 100.0):
        r = 2.72
        for a in (180, 0):
            cv2.ellipse(img, p(x, 0), (int(r * PX * s), int(r * PX * s)), 0, a, a + 90, 28, -1, **kw)
        cv2.circle(img, p(x, 0), int(r * PX * s), 28, int(0.07 * PX) + 1, **kw)
    for r in range(6):
        for c in range(5):
            x, y = 45 + 2 * c + r % 2, -3 + r
            cv2.rectangle(img, p(x, y), p(x + 1, y + 1), 28, -1, **kw)
    for text, x in (('camera', 7.0), ('calibration', 71.0)):
        cv2.putText(img, text, (int((x + LEFT) * PX), int((1.2 + TOP) * PX)), cv2.FONT_HERSHEY_DUPLEX,
                    PX / 11.5, 40, 6, cv2.LINE_AA)
    # the bed in front of it: dark and rough
    y = int((TOP + 4.95) * PX)
    rng = np.random.default_rng(1)
    bed = rng.normal(34, 9, (img.shape[0] - y, img.shape[1])).astype(np.float32)
    dots = (rng.random(bed.shape) > 0.9993).astype(np.float32) * 6000
    img[y:] = np.clip(bed + cv2.GaussianBlur(dots, (0, 0), 2.2), 0, 235)
    return img


def picture(state, cam):
    global _strip
    if _strip is None:
        _strip = _draw()
    p = state['pos']
    x, y = (p['x'], p['y']) if cam == 'cam1' else (p['x1'], p['y1'])
    z = (p['z'] + p['z1'] + p['z2'] + p['z3']) / 4
    dx, dy = x - AT[cam][0], y - AT[cam][1]
    # the head over the board's middle sees BOARD at SEEN: dx is 50 there
    src = (BOARD + (dx + LEFT, dy + TOP)) * PX
    m = cv2.getPerspectiveTransform(np.float32(src), SEEN[cam])
    img = cv2.warpPerspective(_strip, m, (W, H), flags=cv2.INTER_AREA, borderMode=cv2.BORDER_CONSTANT, borderValue=70)
    # past the strip's back: the chamber
    cv2.rectangle(img, (0, 0), (W, 135 if cam == 'cam1' else 205), 40, -1)
    away = abs(z - FOCUS_Z)
    img = cv2.GaussianBlur(img, (0, 0), 1.6 + min(away, 20))
    # the nozzle, in the top of every picture
    top, cx = (130, 745) if cam == 'cam1' else (195, 800)
    cv2.fillConvexPoly(img, np.int32([(cx - 190, 0), (cx + 190, 0), (cx + 35, top), (cx - 35, top)]), 96, cv2.LINE_AA)
    light = np.linspace(1.04, 0.94, W, dtype=np.float32)[None, :]
    noise = np.random.default_rng().normal(0, 1.6, (H, W)).astype(np.float32)
    return np.clip(img * light + noise, 0, 255).astype(np.uint8)


def jpeg(state, cam, quality=80):
    ok, out = cv2.imencode('.jpg', picture(state, cam), [cv2.IMWRITE_JPEG_QUALITY, max(10, min(quality, 95))])
    return out.tobytes()
