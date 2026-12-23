#!/usr/bin/env python3
# Kiln simulator, Snapmaker U1 run natively: the world between the boards.
#
# Each board's QEMU has a host channel (-chardev socket,id=kiln): event
# records out, input records in (KilnRecord, qemu/hw/arm/kiln_common.h:
# u64 time, u8 type, u8 unit, u16 index, u32 value, little endian). The
# main board runs the docks; its EV_TOOL records (unit: the head; value:
# bit 0 active, bit 1 grab_valid) become the head board's analog inputs
# on its hall sensors (active PB1, grab_valid PA3). The page's world does
# the same in the browser. Its EV_GAP records (unit: the head; value: the
# gap under the nozzle in um) go to that head as IN_VALUE unit 0 index 0,
# for its inductance coil.
#
# The main board's feeders hold each lane's filament: its EV_FILAMENT
# records (unit: the lane = the head; value: bit 0 the filament at the
# head's switch) become that head's switch (PA1, an analog button). A
# head's EV_EXTRUDE records (the um its extruder moved) go back to the
# main board as IN_VALUE unit 1, index the head. The heads' other events
# are read and dropped: a channel nobody reads fills up and stalls its
# board.
#
# With --lava-io PATH the relay also serves the lava_io stand-in
# (py/u1/host/bin/lava_io) on that socket: the SoC's power rails to the
# MCUs. A board is reset (IN_RESET) when its rail comes back on. The same
# socket takes "filament LANE out|in|loaded": no filament in the lane,
# filament put in at the feeder's port, or loaded to the nozzle.
#
# relay.py [--lava-io PATH] MAIN_SOCKET HEAD0_SOCKET [HEAD1_SOCKET ...]
import os
import select
import socket
import struct
import sys
import time

REC = struct.Struct("<QBBHI")
EV_TOOL = 10
EV_GAP = 11
EV_FILAMENT = 12
EV_EXTRUDE = 13
IN_ANALOG = 0x82
IN_RESET = 0x83
IN_VALUE = 0x84
PRESSED, IDLE = 0, 3911 << 4      # 16-bit levels (the board keeps 12)
ACTIVE = (1, 1)                   # PB1
GRAB_VALID = (0, 3)               # PA3
FILAMENT_SWITCH = (0, 1)          # PA1
LANE_STATES = {"out": 0, "in": 1, "loaded": 2}
LAVA_NAMES = ("MAIN_MCU_POWER", "HEAD_MCU_POWER", "HEAD_MCU0_BOOT",
              "HEAD_MCU1_BOOT", "HEAD_MCU2_BOOT", "HEAD_MCU3_BOOT")


def connect(path):
    while True:
        try:
            s = socket.socket(socket.AF_UNIX)
            s.connect(path)
            return s
        except OSError:
            time.sleep(0.2)


def analog(sock, pin, pressed):
    port, idx = pin
    sock.sendall(REC.pack(0, IN_ANALOG, port, idx, PRESSED if pressed else IDLE))


class LavaIo:
    """The SoC's GPIOs to the MCUs, as lava_io sets them."""

    def __init__(self, main_sock, heads):
        self.main, self.heads = main_sock, heads
        self.values = {n: 1 if n.endswith("POWER") else 0 for n in LAVA_NAMES}

    def command(self, line):
        words = line.split()
        if words and words[0] == "filament":
            if (len(words) != 3 or words[1] not in ("0", "1", "2", "3")
                    or words[2] not in LANE_STATES):
                return "error: filament LANE out|in|loaded"
            self.main.sendall(REC.pack(0, IN_VALUE, 2, int(words[1]),
                                       LANE_STATES[words[2]]))
            return "ok"
        if not words or words[0] not in ("set", "get"):
            return "error: set, get or filament"
        if words[0] == "get":
            names = words[1:] or list(LAVA_NAMES)
            bad = [n for n in names if n not in self.values]
            if bad:
                return "error: unknown %s" % " ".join(bad)
            return " ".join("%s=%d" % (n, self.values[n]) for n in names)
        changes = []
        for w in words[1:]:
            name, _, val = w.partition("=")
            if name not in self.values or val not in ("0", "1"):
                return "error: bad %s" % w
            changes.append((name, int(val)))
        for name, val in changes:
            old, self.values[name] = self.values[name], val
            if old or not val or not name.endswith("POWER"):
                continue
            boards = [self.main] if name == "MAIN_MCU_POWER" else self.heads
            for b in boards:
                b.sendall(REC.pack(0, IN_RESET, 0, 0, 0))
            print("relay: %s on, %d board(s) reset" % (name, len(boards)),
                  flush=True)
        return "ok"


def main(argv):
    lava_path = None
    if len(argv) > 2 and argv[1] == "--lava-io":
        lava_path, argv = argv[2], argv[2:]
    main_sock = connect(argv[1])
    heads = [connect(p) for p in argv[2:]]
    print("relay: main and %d heads connected" % len(heads), flush=True)
    lava = LavaIo(main_sock, heads)
    listener = None
    if lava_path:
        try:
            os.unlink(lava_path)
        except FileNotFoundError:
            pass
        listener = socket.socket(socket.AF_UNIX)
        listener.bind(lava_path)
        listener.listen(4)
    boards = [main_sock] + heads
    clients = {}
    bufs = {s: b"" for s in boards}
    while True:
        watch = boards + list(clients) + ([listener] if listener else [])
        ready, _, _ = select.select(watch, [], [])
        for s in ready:
            if s is listener:
                c, _ = s.accept()
                clients[c] = b""
                continue
            if s in clients:
                data = s.recv(4096)
                clients[s] += data
                if data and b"\n" not in clients[s]:
                    continue
                line = clients.pop(s).decode(errors="replace").strip()
                if line:
                    try:
                        s.sendall((lava.command(line) + "\n").encode())
                    except OSError:
                        pass
                s.close()
                continue
            data = s.recv(65536)
            if not data:
                return
            buf = bufs[s] + data
            n = len(buf) // REC.size * REC.size
            bufs[s] = buf[n:]
            if s is not main_sock:
                head = heads.index(s)
                for off in range(0, n, REC.size):
                    t, typ, unit, idx, val = REC.unpack_from(buf, off)
                    if typ == EV_EXTRUDE:
                        main_sock.sendall(REC.pack(0, IN_VALUE, 1, head, val))
                continue
            for off in range(0, n, REC.size):
                t, typ, unit, idx, val = REC.unpack_from(buf, off)
                if typ == EV_FILAMENT and unit < len(heads):
                    analog(heads[unit], FILAMENT_SWITCH, val & 1)
                    print("relay: lane %d %s the switch"
                          % (unit, "at" if val & 1 else "clear of"), flush=True)
                elif typ == EV_TOOL and unit < len(heads):
                    analog(heads[unit], ACTIVE, val & 1)
                    analog(heads[unit], GRAB_VALID, val & 2)
                    print("relay: head %d active %d grab_valid %d"
                          % (unit, val & 1, (val >> 1) & 1), flush=True)
                elif typ == EV_GAP and unit < len(heads):
                    heads[unit].sendall(REC.pack(0, IN_VALUE, 0, 0, val))


if __name__ == "__main__":
    main(sys.argv)
