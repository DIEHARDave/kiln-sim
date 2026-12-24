#!/bin/bash
# Kiln simulator: Snapmaker's stock U1 system (its rootfs as shipped) on a
# QEMU virt board, as PAXX's scripts/dev/qemu.sh boots it: virtio GPU at
# the panel's 480x320, virtio multitouch, the data disk from make-disk.sh.
# Its screen (gui) talks to the host's Moonraker through the bridge;
# screen.py shows it and takes touches (screen-qmp.sock; qmp.sock is free
# for anything else).
# Env: U1S_DIR (rootfs.img, kernel, disk.img; default /data/dev/u1-stock-sim),
# U1S_MOONRAKER (host:port seen from the guest, default 10.0.2.2:7125),
# RESET=1 remakes the data disk (Snapmaker's first-boot wizard again).
set -e
HERE="$(cd "$(dirname "$0")" && pwd)"
DIR="${U1S_DIR:-/data/dev/u1-stock-sim}"
KERNEL="$DIR/kernel-open-6.1-20260112-d688db2-vmlinuz"
KERNEL_URL=https://github.com/Snapmaker-U1-Extended-Firmware/base-kernel/releases/download/20260112-d688db2/kernel-open-6.1-20260112-d688db2-vmlinuz
KERNEL_SHA256=2ebcebbc4b524e76e3a3ff9fef704478853f2d90e4d273221dfc4a5e0dfe5498
cd "$DIR"
if [ ! -f "$KERNEL" ]; then
    wget -q -O "$KERNEL.tmp" "$KERNEL_URL"
    echo "$KERNEL_SHA256  $KERNEL.tmp" | sha256sum -c --quiet
    mv "$KERNEL.tmp" "$KERNEL"
fi
[ -f rootfs.img ] || { echo "no $DIR/rootfs.img (stock rootfs squashfs)"; exit 1; }
MR="${U1S_MOONRAKER:-10.0.2.2:7125}"
if [ ! -f disk.img ] || [ -n "$RESET" ]; then
    "$HERE/make-disk.sh" disk.img "$MR"
else
    # the sim's files on oem as this checkout has them, and this start's
    # Moonraker (the disk keeps everything else: gui's settings, the wizard)
    OEM="disk.img?offset=$((128 << 20))"
    e2fsck -p "$OEM" >/dev/null 2>&1 || true
    put() { debugfs -w -R "rm $2" "$OEM" >/dev/null 2>&1 || true; debugfs -w -R "write $1 $2" "$OEM" >/dev/null 2>&1; }
    T="$(mktemp)"
    echo "$MR" > "$T"
    put "$T" /sim/moonraker
    rm -f "$T"
    put "$HERE/oem/sim/moonraker-bridge.py" /sim/moonraker-bridge.py
    put "$HERE/S60klipper" /overlay/upper/etc/init.d/S60klipper
    put "$HERE/S61moonraker" /overlay/upper/etc/init.d/S61moonraker
    for d in /overlay/upper/etc/network /overlay/upper/etc/network/interfaces.d; do
        debugfs -w -R "mkdir $d" "$OEM" >/dev/null 2>&1 || true
    done
    T="$(mktemp)"
    printf "auto eth0\niface eth0 inet dhcp\n" > "$T"
    put "$T" /overlay/upper/etc/network/interfaces.d/eth0
    rm -f "$T"
fi
APPEND="console=ttyAMA0,115200 earlycon=pl011,mmio32,0x09000000"
APPEND="$APPEND systemd.volatile=overlay ro rootwait rootfstype=squashfs root=/dev/vda"
APPEND="$APPEND storagemedia=emmc androidboot.storagemedia=emmc androidboot.mode=normal androidboot.verifiedbootstate=orange android_slotsufix=_a vertype=rel"
APPEND="$APPEND androidboot.fwver=ddr-v1.07-6e9ae14bbb,bl31-v1.21,bl32-v1.07,uboot-3ed3e17641-12/30/2025"
APPEND="$APPEND video=Virtual-1:480x320 net.ifnames=0 initcall_blacklist=rockchip_drm_init"
rm -f qmp.sock screen-qmp.sock serial.sock
exec qemu-system-aarch64 \
    -machine virt -cpu cortex-a57 -smp 2 -m 1024 \
    -display none \
    -chardev socket,id=ser,path=serial.sock,server=on,wait=off,logfile=serial.log \
    -serial chardev:ser \
    -qmp unix:qmp.sock,server=on,wait=off \
    -qmp unix:screen-qmp.sock,server=on,wait=off \
    -global virtio-mmio.force-legacy=false \
    -device virtio-gpu-device,xres=480,yres=320 \
    -device virtio-multitouch-device \
    -kernel "$KERNEL" -append "$APPEND" \
    -netdev user,id=net0,hostfwd=tcp:127.0.0.1:${U1S_SSH:-7422}-:22 \
    -device virtio-net-device,netdev=net0 \
    -drive if=none,file=disk.img,format=raw,id=hd1 -device virtio-blk-device,drive=hd1 \
    -drive if=none,file=rootfs.img,format=raw,readonly=on,id=hd0 -device virtio-blk-device,drive=hd0
