#!/bin/bash
# Kiln simulator: install a U1 .bin in the running stock VM (run.sh with
# U1S_EMMC) with Snapmaker's own updater, as the printer's Local Update
# does: systemUpgrade.sh upgrade all. On Kiln OS, with its u1-update. The
# MCUs are mcu/u1mcu.py's.
# Prints the updater's log and the A/B data after; if the update went
# through, the VM reboots by itself (u1boot.py's log, run.log).
# usage: update-test.sh <file.bin>       Env: U1S_DIR, PORT (8399)
set -e
HERE="$(cd "$(dirname "$0")" && pwd)"
BIN="$(realpath "$1")"
cd "${U1S_DIR:-/data/dev/u1-stock-sim}"
PORT=${PORT:-8399}
python3 -m http.server "$PORT" --bind 127.0.0.1 --directory "$(dirname "$BIN")" >/dev/null 2>&1 &
WEB=$!
trap 'kill $WEB 2>/dev/null' EXIT
python3 - "$(basename "$BIN")" "$PORT" "${TIMEOUT:-900}" <<'EOP'
import re, socket, sys, time
name, port, limit = sys.argv[1], sys.argv[2], float(sys.argv[3])
s = socket.socket(socket.AF_UNIX)
s.connect('serial.sock')
s.settimeout(1)
# Kiln OS's console asks who: root, with the password it ships with
s.sendall(b'\n')
time.sleep(3)
try:
    if b'login:' in s.recv(65536):
        for w in (b'root\n', b'root\n'):
            s.sendall(w)
            time.sleep(12)      # the guest runs slower than the wall
except socket.timeout:
    pass
s.sendall(("\nexport PATH=/oem/sim/bin:$PATH; rm -f /userdata/*.bin; "
           # an update clears the overlay, and the sim's DHCP setup with it
           "ip link set eth0 up; ip addr add 10.0.2.15/24 dev eth0 2>/dev/null; sleep 1; "
           "wget -q -O /userdata/update.bin http://10.0.2.2:%s/%s; "
           "if [ -x /usr/bin/u1-update ]; then u1-update install /userdata/update.bin --reboot; "
           "else bash /home/lava/bin/systemUpgrade.sh upgrade all /userdata/update.bin; fi; "
           "echo UPDATER-EXIT=$?\n" % (port, name)).encode())
buf, end = '', time.time() + limit
while time.time() < end:
    try:
        d = s.recv(65536)
    except socket.timeout:
        continue
    if not d:
        break
    buf += d.decode('utf-8', 'replace').replace('\r', '')
    if re.search(r'UPDATER-EXIT=\d+\n', buf) or 'reboot: Restarting system' in buf:
        break
keep = re.compile(r'\[UPG\]|UPDATER-EXIT=\d|dfu-util:|check failed|not supported|'
                  r'updateEngine|update.*(success|fail|error)|(write|Write|check).*(ok|fail|error)|Restarting system', re.I)
for ln in buf.split('\n'):
    if keep.search(ln):
        print(ln[:200])
EOP
sleep 1
python3 "$HERE/u1boot.py" show emmc.img
