#!/bin/bash
# Kiln simulator: the stock U1's data disk (misc, oem, userdata, as PAXX's
# scripts/dev/qemu.sh lays it out), with the sim's files on oem: the
# overlay upper layer (/oem/.debug keeps it) that swaps klippy and
# Moonraker for the bridge to the host's Moonraker, and DHCP on eth0.
# With U1S_KLIPPY=1 (klippy in the VM, run-klippy.sh): Snapmaker's own klippy
# and Moonraker run in the VM instead, on the emulated boards (klippy/).
# With U1S_EMMC=<unpacked update.img> the disk is the printer's whole eMMC
# instead (both slots, misc, oem, userdata: u1boot.py make).
# usage: make-disk.sh <disk.img> [moonraker host:port]
set -e
HERE="$(cd "$(dirname "$0")" && pwd)"
SITE=usr/lib/python3.11/site-packages
DISK="$1"
MR="${2:-10.0.2.2:7125}"
[ -n "$DISK" ] || { echo "usage: $0 <disk.img> [host:port]"; exit 1; }
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
mkdir -p "$T/oem/sim" "$T/oem/overlay/upper/etc/init.d" "$T/oem/overlay/work" "$T/userdata"
touch "$T/oem/.debug"
cp "$HERE/oem/sim/moonraker-bridge.py" "$T/oem/sim/"
echo "$MR" > "$T/oem/sim/moonraker"
if [ -n "$U1S_KLIPPY" ]; then
    install -m 755 "$HERE/klippy/S60klipper" "$T/oem/overlay/upper/etc/init.d/"
    mkdir -p "$T/oem/overlay/upper/$SITE" "$T/oem/sim/py"
    cp "$HERE/klippy/sitecustomize.py" "$T/oem/overlay/upper/$SITE/"
    cp "$HERE/../../py/u1/host/spidev.py" "$HERE/../../py/u1/host/gpiod.py" "$HERE/klippy/js.py" "$T/oem/sim/py/"
    [ -z "$CONTROL_PORT" ] || echo "http://10.0.2.2:$CONTROL_PORT" > "$T/oem/sim/controls"
else
    install -m 755 "$HERE/S60klipper" "$HERE/S61moonraker" "$T/oem/overlay/upper/etc/init.d/"
fi
# The virt board's network card (the bridge's way to the host): DHCP.
mkdir -p "$T/oem/overlay/upper/etc/network/interfaces.d"
printf 'auto eth0\niface eth0 inet dhcp\n' > "$T/oem/overlay/upper/etc/network/interfaces.d/eth0"
if [ -n "$U1S_EMMC" ]; then
    # the MCUs for Snapmaker's updater (mcu/u1mcu.py, update-test.sh)
    mkdir -p "$T/oem/sim/bin"
    # An update clears the overlay, and the new slot's own S60klipper then
    # looks for the MCUs on USB, where the VM has none, and tries to restore
    # them before the slot is committed (S99). Snapmaker's flag skips that.
    touch "$T/oem/.skip_checking_mcu"
    for n in lava_io lsusb dfu-util; do install -m 755 "$HERE/mcu/u1mcu.py" "$T/oem/sim/bin/$n"; done
    # the printer's whole eMMC (u1boot.py), from an unpacked update.img
    python3 "$HERE/u1boot.py" make "$U1S_EMMC" "$DISK" --oem "$T/oem" --userdata "$T/userdata"
    exit 0
fi
rm -f "$DISK.tmp"
truncate -s 2G "$DISK.tmp"
parted "$DISK.tmp" --script mklabel gpt \
    mkpart misc 2MiB 128MiB mkpart oem 128MiB 1024MiB mkpart userdata 1024MiB 2047MiB
mkfs.ext4 -q -F -L oem -E offset=$((128 << 20)) -d "$T/oem" "$DISK.tmp" $((896 * 1024))
mkfs.ext4 -q -F -L userdata -E offset=$((1024 << 20)) -d "$T/userdata" "$DISK.tmp" $((1023 * 1024))
mv "$DISK.tmp" "$DISK"
echo "made $DISK (Moonraker $MR)"
