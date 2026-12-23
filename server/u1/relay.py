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
# The heads' own events are read and dropped: a channel nobody reads
# fills up and stalls its board.
#
# relay.py MAIN_SOCKET HEAD0_SOCKET [HEAD1_SOCKET ...]
import select
import socket
import struct
import sys
import time

REC = struct.Struct("<QBBHI")
EV_TOOL = 10
EV_GAP = 11
IN_ANALOG = 0x82
IN_VALUE = 0x84
PRESSED, IDLE = 0, 3911 << 4      # 16-bit levels (the board keeps 12)
ACTIVE = (1, 1)                   # PB1
GRAB_VALID = (0, 3)               # PA3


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


def main():
    main_sock = connect(sys.argv[1])
    heads = [connect(p) for p in sys.argv[2:]]
    print("relay: main and %d heads connected" % len(heads), flush=True)
    buf = b""
    while True:
        ready, _, _ = select.select([main_sock] + heads, [], [])
        for s in ready:
            data = s.recv(65536)
            if not data:
                return
            if s is not main_sock:
                continue
            buf += data
            n = len(buf) // REC.size * REC.size
            for off in range(0, n, REC.size):
                t, typ, unit, idx, val = REC.unpack_from(buf, off)
                if typ == EV_TOOL and unit < len(heads):
                    analog(heads[unit], ACTIVE, val & 1)
                    analog(heads[unit], GRAB_VALID, val & 2)
                    print("relay: head %d active %d grab_valid %d"
                          % (unit, val & 1, (val >> 1) & 1), flush=True)
                elif typ == EV_GAP and unit < len(heads):
                    heads[unit].sendall(REC.pack(0, IN_VALUE, 0, 0, val))
            buf = buf[n:]

if __name__ == "__main__":
    main()
