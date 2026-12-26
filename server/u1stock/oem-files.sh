#!/bin/bash
# Kiln simulator: the sim's files on the stock U1's oem partition (the
# overlay's upper layer and /oem/sim), on a disk that make-disk.sh made: at
# each start of the VM (run.sh), and between its boots when Snapmaker's
# system is next (run-klippy.sh --between-boots, CLEAR=1).
# usage: oem-files.sh <disk> <oem's offset in it>   Env: U1S_MOONRAKER,
#        U1S_KLIPPY, CONTROL_PORT as for run.sh
set -e
HERE="$(cd "$(dirname "$0")" && pwd)"
DISK="$1" OEMOFF="$2" MR="${U1S_MOONRAKER:-10.0.2.2:7125}"
OEM="$DISK?offset=$OEMOFF"
e2fsck -p "$OEM" >/dev/null 2>&1 || true
has() { ! debugfs -R "stat $1" "$OEM" 2>&1 | grep -q "File not found"; }
put() { debugfs -w -R "rm $2" "$OEM" >/dev/null 2>&1 || true; debugfs -w -R "write $1 $2" "$OEM" >/dev/null 2>&1; }
T="$(mktemp)"
echo "$MR" > "$T"
put "$T" /sim/moonraker
rm -f "$T"
put "$HERE/oem/sim/moonraker-bridge.py" /sim/moonraker-bridge.py
# Snapmaker's system clears its overlay at a start without /oem/.debug, which
# its updater takes away. The sim's files live in that overlay and need the
# flag, so the clearing is done here: the old one is moved out of the way
if [ -n "$CLEAR" ] && ! has /.debug && has /overlay/upper; then
    n=1
    while has /sim/cleared-$n-upper; do n=$((n + 1)); done
    # work/ too: the kernel keeps in it which upper/ it belongs to, and
    # refuses another ("overlayfs: failed to verify upper")
    for d in upper work; do
        has /overlay/$d || continue
        debugfs -w -R "link /overlay/$d /sim/cleared-$n-$d" "$OEM" >/dev/null 2>&1
        debugfs -w -R "unlink /overlay/$d" "$OEM" >/dev/null 2>&1
    done
    # (its ".." and the link counts)
    e2fsck -fy "$OEM" >/dev/null 2>&1 || true
    echo "no /oem/.debug: the overlay cleared, as Snapmaker's start does (kept as /oem/sim/cleared-$n-*)"
fi
put /dev/null /.debug
for d in /overlay /overlay/upper /overlay/work /overlay/upper/etc /overlay/upper/etc/init.d; do
    debugfs -w -R "mkdir $d" "$OEM" >/dev/null 2>&1 || true
done
SITE=/overlay/upper/usr/lib/python3.11/site-packages
if [ -n "$U1S_KLIPPY" ]; then
    put "$HERE/klippy/S60klipper" /overlay/upper/etc/init.d/S60klipper
    debugfs -w -R "rm /overlay/upper/etc/init.d/S61moonraker" "$OEM" >/dev/null 2>&1 || true
    for d in /overlay/upper/usr /overlay/upper/usr/lib /overlay/upper/usr/lib/python3.11 $SITE /sim/py; do
        debugfs -w -R "mkdir $d" "$OEM" >/dev/null 2>&1 || true
    done
    put "$HERE/klippy/sitecustomize.py" $SITE/sitecustomize.py
    put "$HERE/../../py/u1/host/spidev.py" /sim/py/spidev.py
    put "$HERE/../../py/u1/host/gpiod.py" /sim/py/gpiod.py
    # the spools' tags, from the Peripherals card's controls on the host
    put "$HERE/klippy/js.py" /sim/py/js.py
    T="$(mktemp)"
    [ -z "$CONTROL_PORT" ] || echo "http://10.0.2.2:$CONTROL_PORT" > "$T"
    chmod 644 "$T"      # Kiln's klippy is not root
    put "$T" /sim/controls
    rm -f "$T"
else
    put "$HERE/S60klipper" /overlay/upper/etc/init.d/S60klipper
    put "$HERE/S61moonraker" /overlay/upper/etc/init.d/S61moonraker
    debugfs -w -R "rm $SITE/sitecustomize.py" "$OEM" >/dev/null 2>&1 || true
fi
for d in /overlay/upper/etc/network /overlay/upper/etc/network/interfaces.d; do
    debugfs -w -R "mkdir $d" "$OEM" >/dev/null 2>&1 || true
done
T="$(mktemp)"
printf "auto eth0\niface eth0 inet dhcp\n" > "$T"
put "$T" /overlay/upper/etc/network/interfaces.d/eth0
rm -f "$T"
