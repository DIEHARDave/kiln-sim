# SPDX-License-Identifier: GPL-3.0-or-later
# Kiln simulator, the Sovol M1D on native boards (kiln_native.py --m1d):
# what is between its seven boards (qemu/hw/arm/kiln_m1d.c).
#
#  - CanLink: the CAN bus that joins them, and Linux's end of the USB-to-CAN
#    bridge (can0): klippy's CAN sockets. The boards' byte rings carry
#    frames laid out as struct can_frame, byte 5 naming the wire.
#  - can_module(): python-can, the little serialhdl uses of it.
#  - M1dWorld: the printer around the boards: the axes and their switches,
#    the bed under the eddy coil, the nozzle docks and the changer's lock,
#    the feeder's filaments.
#
# This file may be distributed under the terms of the GNU GPLv3 license.
import bisect, collections, json, logging, math, os, socket, struct, threading, time, types

FRAME = struct.Struct('<IBBBB8s')
FRAME_SIZE = 16
WIRE_CAN, WIRE_USB, WIRE_SERIAL = 0, 1, 2
CAN_EFF_FLAG, CAN_ERR_FLAG = 0x80000000, 0x20000000


######################################################################
# The bus
######################################################################

class CanError(Exception):
    pass


class Message:
    def __init__(self, arbitration_id=0, data=None, is_extended_id=True,
                 dlc=None, **kw):
        self.arbitration_id = arbitration_id
        self.data = bytearray(data or b'')
        self.is_extended_id = is_extended_id
        self.dlc = len(self.data) if dlc is None else dlc


class CanSocket:
    """One of klippy's sockets on can0"""

    def __init__(self, link, filters):
        self.link = link
        self.filters = [(f['can_id'], f['can_mask']) for f in filters or []]
        self.ours, self.theirs = socket.socketpair(socket.AF_UNIX,
                                                   socket.SOCK_SEQPACKET)
        for s in (self.ours, self.theirs):
            s.setblocking(False)
            s.setsockopt(socket.SOL_SOCKET, socket.SO_SNDBUF, 1 << 21)
        self.waiting = []
        link.sockets.append(self)

    def fileno(self):
        return self.theirs.fileno()

    def send(self, msg, timeout=None):
        can_id = msg.arbitration_id | (CAN_EFF_FLAG if msg.is_extended_id else 0)
        self.theirs.send(FRAME.pack(can_id, len(msg.data), 0, 0, 0, bytes(msg.data)))

    def take(self):
        # the frames klippy sent
        while True:
            try:
                f = self.ours.recv(FRAME_SIZE)
            except BlockingIOError:
                return
            if len(f) != FRAME_SIZE:
                return
            yield f

    def shutdown(self):
        if self in self.link.sockets:
            self.link.sockets.remove(self)
            self.ours.close()
            self.theirs.close()
    close = shutdown

    def wants(self, can_id):
        return not self.filters or any((can_id ^ i) & m == 0 for i, m in self.filters)

    def deliver(self, frame):
        # a full socket keeps the frames in order for the next run
        self.waiting.append(frame)
        self.flush()

    def flush(self):
        while self.waiting:
            try:
                self.ours.send(self.waiting[0])
            except BlockingIOError:
                return
            self.waiting.pop(0)


class CanDoor:
    """The bridge board's USB device for programs elsewhere (the printer's
    system in its VM): a Unix socket. can0's frames, both ways; or, with
    serial, the bytes of the port the board has in its boot loader. Connected
    while the board shows that device."""

    def __init__(self, path, serial=False):
        self.path, self.serial = path, serial
        self.listener = self.sock = None
        self.plug(False)
        self.got = self.out = b''
        self.looks = 0

    def take(self):
        if self.listener is None:
            return
        if self.sock is None:
            self.looks += 1
            if self.looks % 100:
                return
            try:
                self.sock = self.listener.accept()[0]
            except BlockingIOError:
                return
            self.sock.setblocking(False)
            self.got = self.out = b''
        try:
            d = self.sock.recv(65536)
        except BlockingIOError:
            return
        except OSError:
            d = b''
        if not d:
            return self.drop()
        if self.serial:
            for i in range(0, len(d), 8):
                yield FRAME.pack(0, len(d[i:i + 8]), 0, 0, 0, d[i:i + 8])
            return
        self.got += d
        while len(self.got) >= FRAME_SIZE:
            f, self.got = self.got[:FRAME_SIZE], self.got[FRAME_SIZE:]
            yield f

    def deliver(self, frames):
        if self.sock is None:
            return
        # (frames nobody takes are lost, as in a full receive queue)
        if len(self.out) < 1 << 18:
            self.out += frames
        try:
            self.out = self.out[self.sock.send(self.out):]
        except BlockingIOError:
            pass
        except OSError:
            self.drop()

    def plug(self, up):
        # (a socket that listens takes connections, looked at or not)
        self.drop()
        if self.listener is not None:
            self.listener.close()
            self.listener = None
        try:
            os.unlink(self.path)
        except OSError:
            pass
        if up:
            self.listener = socket.socket(socket.AF_UNIX)
            self.listener.bind(self.path)
            self.listener.listen(1)
            self.listener.setblocking(False)

    def drop(self):
        if self.sock is not None:
            self.sock.close()
            self.sock = None


class CanLink:
    """The boards' CAN bus, and the bridge board's USB cable to can0"""

    def __init__(self, boards, bridge):
        self.boards = boards
        self.bridge = bridge
        self.sockets = []
        self.into = {b: b'' for b in boards}    # frames their rings had no room for
        self.frames = {b.name: 0 for b in boards}
        self.off = set()        # boards that aren't plugged in (M1dWorld)
        self.door = self.serial = None      # CanDoor

    def _put(self, board, data):
        if board.name in self.off:
            self.into[board] = b''
            return
        data = self.into[board] + data
        n = board.write_rx(data) if data else 0
        self.into[board] = data[n:]

    def before(self):
        # klippy's frames out to the bridge, before the boards run
        out = []
        for s in self.sockets:
            s.flush()
        for s in self.sockets + [d for d in (self.door, self.serial) if d]:
            wire = WIRE_SERIAL if s is self.serial else WIRE_USB
            for f in s.take():
                out.append(f[:5] + bytes([wire, 0, 0]) + f[8:])
        for b in self.boards:
            self._put(b, b''.join(out) if b is self.bridge else b'')

    def after(self):
        # the boards' frames to the others and to klippy; True: klippy has some
        to_klippy = False
        to_door = []
        for b in self.boards:
            if not b.tx_pending():
                continue
            data = b.read_tx()
            if b.name in self.off:
                continue
            self.frames[b.name] += len(data) // FRAME_SIZE
            bus = []
            for i in range(0, len(data), FRAME_SIZE):
                f = data[i:i + FRAME_SIZE]
                if f[5] == WIRE_CAN:
                    bus.append(f)
                    continue
                if f[5] == WIRE_SERIAL:
                    if self.serial is not None:
                        self.serial.deliver(f[8:8 + min(f[4], 8)])
                    continue
                f = f[:5] + b'\0\0\0' + f[8:]
                can_id = struct.unpack_from('<I', f)[0]
                to_door.append(f)
                for s in self.sockets:
                    if s.wants(can_id):
                        s.deliver(f)
                        to_klippy = True
            if bus:
                bus = b''.join(bus)
                for other in self.boards:
                    if other is not b:
                        self._put(other, bus)
        if to_door and self.door is not None:
            self.door.deliver(b''.join(to_door))
        return to_klippy


def can_module(link):
    def bus(channel=None, can_filters=None, bustype=None, interface=None, **kw):
        if channel != 'can0':
            raise OSError(19, 'No such device')
        return CanSocket(link, can_filters)
    m = types.ModuleType('can')
    m.CanError, m.Message = CanError, Message
    m.interface = types.SimpleNamespace(Bus=bus)
    return m


######################################################################
# The printer
######################################################################

EV_RESET, EV_POSITION, EV_AIR, EV_USB = 4, 20, 21, 22
USB_GS = 0x606f         # the bridge's product id as Klipper's gs_usb
IN_GPIO_LEVEL, IN_VALUE = 0x81, 0x84
IV_MOTOR, IV_EDDY, IV_AMBIENT = 0, 1, 2

# the motors as the boards number them (kiln_m1d.c MotorDef)
MOTORS = {
    'main': ('x', 'x1', 'y', 'y1', 'z', 'z1', 'z2', 'z3'),
    't0': ('e0', 'lift'),
    'flex': ('e1',),
    'feed': ('selector', 'feed'),
}


def pin(name):
    return ord(name[0]) - ord('A'), int(name[1:])


# The eddy coil's frequency over the bed (mm between the nozzle and the
# bed, Hz): the curve a real M1D's factory calibration stored
EDDY = [(0.05, 5875026.972), (0.25, 5863313.709), (0.45, 5852328.874),
        (0.65, 5842380.189), (0.85, 5833549.542), (1.05, 5825512.171),
        (1.25, 5818341.810), (1.45, 5811964.365), (1.65, 5806073.838),
        (1.85, 5800703.809), (2.05, 5795926.415), (2.25, 5791566.407),
        (2.45, 5787669.520), (2.65, 5784054.884), (2.85, 5780753.374),
        (3.05, 5777745.881), (3.25, 5775024.705), (3.45, 5772498.817),
        (3.65, 5770188.819), (3.85, 5768058.137), (4.05, 5766205.325)]
EDDY_SLOPE0 = (EDDY[1][1] - EDDY[0][1]) / (EDDY[1][0] - EDDY[0][0])
EDDY_TAIL_MM = 2.4      # past the calibration: on towards a coil in free air
EDDY_TAIL_HZ = ((EDDY[-3][1] - EDDY[-1][1]) / (EDDY[-1][0] - EDDY[-3][0])
                * EDDY_TAIL_MM)


def eddy_hz(gap):
    if gap <= EDDY[0][0]:
        return EDDY[0][1] + (gap - EDDY[0][0]) * EDDY_SLOPE0
    if gap >= EDDY[-1][0]:
        return EDDY[-1][1] - EDDY_TAIL_HZ * (1 - math.exp((EDDY[-1][0] - gap)
                                                          / EDDY_TAIL_MM))
    i = bisect.bisect_right(EDDY, (gap, 0.)) or 1
    (a, fa), (b, fb) = EDDY[i - 1], EDDY[i]
    return fa + (fb - fa) * (gap - a) / (b - a)


# The nozzle docks (the changer's X; its Y when parked in one). At 353 the
# empty place where the lock is worked without a nozzle.
DOCK_X = (55.5, 97.5, 139.5, 181.5, 223.5, 265.5)
DOCK_FREE_X = 353.0
DOCK_Y = 357.25
DOCK_DEPTH = 3.0        # the nozzle leaves its dock (and the lock its key) here
DOCK_PINS = ('D2', 'D1', 'D0', 'C12', 'C11', 'C10')
# The lock: a key in the dock turns it as the extruder runs
LOCK_TURN = 3.0         # mm of extruder from stop to stop
LOCK_AT = 2.2

# The feeder: its channels' switches and motion sensors
FEED_SWITCH = ('B10', 'B0', 'A6', 'A4', 'A1', 'C14')
FEED_MOTION = ('B11', 'B1', 'A7', 'A5', 'A3', 'C15')
CHANNEL_MM = 10.0
PULSE_MM = 4.5
FEED_GEAR = 30.0        # from the switch to the feed gear
# from the switch to the toolhead's: what Sovol unloads by, less some
TUBE_MM = (1250.0, 1150.0, 1100.0, 1050.0, 1000.0, 950.0)
HEAD_GEAR = 25.0        # from the toolhead's switch to its extruder gear

# The nozzle calibration's hardware, past the bed: a camera looking up
# (nozzlecam.py has its picture) and a switch a nozzle presses. Where T0 is
# over the camera's middle, and what the other nozzles are off from it, as a
# real M1D measured them (its [tool T1-6] gcode offsets: X and Y where the
# head has to go, Z how much lower to touch)
CAMERA_AT = (301.80, 341.89)
CAMERA_SEES = (8.0, 5.0)        # to its picture's edge and a bit
NOZZLE_OFF = ((0.0, 0.0, 0.0), (-0.891, 0.224, -0.064), (-0.840, 0.448, -0.124),
              (-0.827, 0.240, -0.085), (-0.815, 0.360, -0.058),
              (-0.845, 0.258, -0.042), (-0.778, 0.130, -0.096))
SENSOR_AT, SENSOR_R, SENSOR_H = (295.0, 308.7), 4.0, 0.45

# The trail of where the motors were (GET /path, the page's 3D view): a
# sample every PATH_S of the printer's time while something moves
PATH_S = 0.004
PATH_KEEP = 20000
BED_MID = (165.0, 150.0)


# The boards the printer runs without (their [mcu] is `optional`), and
# whether a new one has them
OPTIONAL = {'feed': True, 'chamber': False}


class M1dWorld:
    def __init__(self, boards, keep=None, link=None):
        self.b = {b.name: b for b in boards}
        self.link = link
        self.plugged = {n: on for n, on in OPTIONAL.items() if n in self.b}
        self.powered = dict.fromkeys(self.plugged, True)    # as QEMU starts them
        self.air = 25.0
        self.keep = keep
        self.lock = threading.Lock()
        self.pos = {}
        self.levels = {}
        self.hz = None
        # the T0 nozzle's height over the bed at the lift's working -2.6
        self.lift_work = -2.6
        self.bed = 0.0              # the plate over the frame's zero
        # the docks and the changer
        self.docked = [True] * 6
        self.head = None            # the nozzle on the head (0-5)
        self.at = None              # the dock the head is in (6: the free place)
        self.turn = 0.0
        # filament: how far each is in (mm from the switch), None: out
        self.lanes = [FEED_GEAR + 1.0] * 6
        self.spool0 = True
        self.wheel = [0.0] * 6
        self.nozzles = [list(o) for o in NOZZLE_OFF]
        self.dirty = True
        self.unsaved, self.saved_at = False, 0.0
        self.trail = collections.deque(maxlen=PATH_KEEP)
        self.trail_n = 0            # samples so far
        self.trail_t = -1.0
        self.trail_due = False      # moved since the last sample
        self.load()
        self._plugs()

    # klippy.worker.ts-shaped controls ---------------------------------
    def load(self):
        try:
            with open(self.keep) as f:
                kept = json.load(f)
        except (OSError, ValueError, TypeError):
            return
        self.docked = [bool(d) for d in kept['docked']]
        self.head, self.turn = kept['head'], kept['turn']
        self.lanes, self.spool0 = kept['lanes'], kept['spool0']
        self.nozzles = kept.get('nozzles', self.nozzles)
        for n in self.plugged:
            self.plugged[n] = kept.get('boards', {}).get(n, self.plugged[n])

    def save(self):
        if not self.keep:
            return
        with open(self.keep + '.tmp', 'w') as f:
            json.dump({'docked': self.docked, 'head': self.head, 'turn': self.turn,
                       'lanes': self.lanes, 'spool0': self.spool0,
                       'nozzles': self.nozzles, 'boards': self.plugged}, f)
        os.replace(self.keep + '.tmp', self.keep)

    def save_soon(self):
        # the filament moves too often to write each time: once a second
        if self.unsaved and time.monotonic() >= self.saved_at + 1.0:
            self.unsaved, self.saved_at = False, time.monotonic()
            self.save()

    def set(self, msg):
        # {"lane": 0 (T0's spool) or 1-6, "in": bool}: filament put in or
        # pulled out; {"dock": 1-6, "in": bool}: a nozzle put in or taken
        # out; {"nozzle": 0-6, "offset": [x, y, z]}: how it sits (NOZZLE_OFF);
        # {"board": "chamber" or "feed", "in": bool}: its cable
        with self.lock:
            on = bool(msg.get('in', True))
            if 'board' in msg:
                if msg['board'] not in self.plugged:
                    raise ValueError("board: %s" % " or ".join(sorted(self.plugged)))
                self.plugged[msg['board']] = on
            if 'lane' in msg:
                n = int(msg['lane'])
                if n == 0:
                    self.spool0 = on
                elif 1 <= n <= 6:
                    self.lanes[n - 1] = FEED_GEAR + 1.0 if on else None
            if 'dock' in msg and 1 <= int(msg['dock']) <= 6:
                self.docked[int(msg['dock']) - 1] = on
            if 'nozzle' in msg:
                x, y, z = (float(v) for v in msg['offset'])
                if not 0 <= int(msg['nozzle']) <= 6:
                    raise ValueError("nozzle: 0 to 6")
                self.nozzles[int(msg['nozzle'])] = [x, y, z]
            self.dirty = True
            self.save()

    def state(self):
        return {'pos': {k: round(v, 4) for k, v in self.pos.items()},
                'docked': self.docked, 'head': None if self.head is None else self.head + 1,
                'locked': self.turn >= LOCK_AT, 'lanes': self.lanes, 'spool0': self.spool0,
                'boards': dict(self.plugged), 'air': round(self.air, 1),
                'eddy_hz': self.hz, 'nozzles': self.nozzles, 'camera': self._in_view(),
                'sensor': self.levels.get(('main', 'E9'), False)}

    def _tips(self):
        # each head's nozzle: (tool, x, y, how high its tip is), where T0
        # would have to be to put its tip there
        p = self.pos
        out = []
        if len(p) < 13:
            return out
        for tool, x, h in ((0, p['x'], p['lift'] - self.lift_work),
                           (None if self.head is None else self.head + 1, p['x1'], 0.0)):
            if tool is not None:
                ox, oy, oz = self.nozzles[tool]
                out.append((tool, x - ox, p['y'] - oy, self._z(x, p['y']) + h - oz))
        return out

    def _in_view(self):
        for tool, x, y, _ in self._tips():
            dx, dy = x - CAMERA_AT[0], y - CAMERA_AT[1]
            if abs(dx) < CAMERA_SEES[0] and abs(dy) < CAMERA_SEES[1]:
                return {'tool': tool, 'dx': round(dx, 4), 'dy': round(dy, 4)}
        return None

    def _sensor(self):
        self.level('main', 'E9', any(
            math.hypot(x - SENSOR_AT[0], y - SENSOR_AT[1]) < SENSOR_R and h <= SENSOR_H
            for _, x, y, h in self._tips()))

    def path(self, since=None):
        # the samples after the first `since` ([time, x, x1, y, z, lift, e0,
        # e1]: s, mm); without it the last one. "n": where to go on from
        with self.lock:
            n = self.trail_n
            new = 1 if since is None or since > n else n - since
            new = min(new, len(self.trail))
            samples = [self.trail[i] for i in range(len(self.trail) - new,
                                                    len(self.trail))]
        return {'n': n, 'time': self._time(), 'path': samples, 'state': self.state()}

    def _time(self):
        return round(self.b['main'].park_time() / 1e9, 4)

    def _record(self, moved):
        self.trail_due = self.trail_due or bool(moved)
        p = self.pos
        if not self.trail_due or len(p) < 13:
            return
        t = self._time()
        if t - self.trail_t < PATH_S:
            return
        self.trail_due, self.trail_t = False, t
        s = (t, p['x'], p['x1'], p['y'], self._z(*BED_MID), p['lift'], p['e0'], p['e1'])
        with self.lock:
            self.trail.append([round(v, 4) for v in s])
            self.trail_n += 1

    # the boards ----------------------------------------------------------
    def level(self, board, name, on):
        key = (board, name)
        if self.levels.get(key) == on:
            return
        port, n = pin(name)
        if self.b[board].input(IN_GPIO_LEVEL, port, n, 1 if on else 0):
            self.levels[key] = on

    def _plugs(self):
        # a cable pulled takes the board's supply and its wires
        for n, on in self.plugged.items():
            if self.powered[n] != on and self.b[n].power(on):
                self.powered[n] = on
                if self.link is not None:
                    (self.link.off.discard if on else self.link.off.add)(n)

    def _air(self):
        # the chamber's air, from its heater's board to what stands in it
        b = self.b.get('chamber')
        for _, typ, _, _, value in b.read_events() if b else ():
            if typ == EV_AIR:
                self.air = struct.unpack('<f', struct.pack('<I', value))[0]
                for n in ('main', 't0', 'nozzle'):
                    self.b[n].input(IN_VALUE, IV_AMBIENT, 0, value)

    def update(self):
        self._plugs()
        self._air()
        moved = {}
        for name, names in MOTORS.items():
            for _, typ, _, index, value in self.b[name].read_events():
                if typ == EV_RESET:
                    logging.info("kiln: m1d: %s: reset", name)
                if typ == EV_POSITION and index < len(names):
                    v = struct.unpack('<f', struct.pack('<I', value))[0]
                    m = names[index]
                    if m in self.pos:
                        moved[m] = moved.get(m, 0.0) + v - self.pos[m]
                    else:
                        moved[m] = 0.0
                    self.pos[m] = v
        if self.link is not None and self.link.door is not None:
            for _, typ, _, _, value in self.b['mcu'].read_events():
                if typ == EV_USB:
                    logging.info("kiln: m1d: the bridge's USB: %s", "%04x" % value if value else "gone")
                    self.link.door.plug(value == USB_GS)
                    self.link.serial.plug(value not in (0, USB_GS))
        self._record(moved)
        if not moved and not self.dirty:
            self.save_soon()
            return
        with self.lock:
            self.dirty = False
            self._step(moved)
            self.unsaved = True
            self.save_soon()

    def _step(self, moved):
        p = self.pos
        if len(p) < 13:
            self.dirty = True       # not every board is up yet
            return
        self.level('t0', 'C15', p['x'] <= -8.9)
        self.level('flex', 'B1', p['x1'] >= 368.4)
        self.level('mcu', 'A4', p['y'] <= 0.0)
        self.level('t0', 'A10', p['lift'] >= 0.0)
        self.level('feed', 'B12', p['selector'] <= 0.0)
        self._eddy()
        self._sensor()
        self._changer(moved.get('e1', 0.0))
        self._filament(moved.get('e1', 0.0), moved.get('feed', 0.0))

    def _z(self, x, y):
        # the gantry's height at x, y, on its four motors ([quad_gantry_level]
        # gantry_corners: z front left, z1 back left, z2 back right, z3
        # front right)
        p = self.pos
        u, v = (x + 60.0) / 470.0, (y + 10.0) / 430.0
        left = p['z'] + (p['z1'] - p['z']) * v
        right = p['z3'] + (p['z2'] - p['z3']) * v
        return left + (right - left) * u

    def nozzle_gap(self):
        p = self.pos
        return (self._z(p['x'], p['y']) + p['lift'] - self.lift_work - self.bed)

    def _eddy(self):
        # the coil rides on the T0 nozzle's lift: once the nozzle is on the
        # plate, it comes no closer
        hz = eddy_hz(max(0.0, self.nozzle_gap()))
        if self.hz is None or abs(hz - self.hz) >= 0.5:
            if self.b['t0'].input(IN_VALUE, IV_EDDY, 0,
                                  struct.unpack('<I', struct.pack('<f', hz))[0]):
                self.hz = hz

    def _changer(self, e):
        p = self.pos
        x, y = p['x1'], p['y']
        at = None
        if y >= DOCK_Y - DOCK_DEPTH:
            for i, dx in enumerate(DOCK_X + (DOCK_FREE_X,)):
                if abs(x - dx) < 2.0:
                    at = i
        if at is not None:
            self.turn = min(LOCK_TURN, max(0.0, self.turn + e))
            if self.at is None and at < 6 and self.head is not None:
                # the head brings its nozzle: into the dock
                if self.docked[at]:
                    logging.warning("kiln: m1d: T%d brought to dock %d, which has"
                                    " its nozzle", self.head + 1, at + 1)
                else:
                    self.docked[at] = True
                    self.head = None
        elif self.at is not None:
            # out of the dock: a locked head takes the nozzle along
            if self.at < 6 and self.turn >= LOCK_AT and self.docked[self.at]:
                self.docked[self.at] = False
                self.head = self.at
                logging.info("kiln: m1d: nozzle T%d on the head", self.at + 1)
            self.save()
        self.at = at
        self.level('flex', 'C14', self.turn >= LOCK_AT)
        for i, name in enumerate(DOCK_PINS):
            self.level('nozzle', name, self.docked[i])

    def _filament(self, e, feed):
        channel = round(self.pos['selector'] / CHANNEL_MM)
        if abs(self.pos['selector'] - channel * CHANNEL_MM) > 2.0:
            channel = None
        at_head = False
        for i, tip in enumerate(self.lanes):
            if tip is not None and (feed or e):
                gears = []
                if i == channel and tip >= FEED_GEAR:
                    gears.append(feed)
                if tip >= TUBE_MM[i] + HEAD_GEAR and i == self.head:
                    # the toolhead's extruder holds it: the feed gear slips
                    gears = [e]
                d = gears[0] if gears else 0.0
                if d:
                    self.lanes[i] = tip = max(FEED_GEAR - 0.1, tip + d)
                    self.wheel[i] += d
            # each nozzle keeps its own filament in the dock: the head's
            # sensor sees the one of the nozzle it carries
            at_head = at_head or (i == self.head and tip is not None and tip >= TUBE_MM[i])
            self.level('feed', FEED_SWITCH[i], tip is not None)
            self.level('feed', FEED_MOTION[i], (self.wheel[i] % PULSE_MM) >= PULSE_MM / 2)
        self.level('flex', 'A4', at_head)
        self.level('main', 'D1', self.spool0)
