#!/bin/bash
# Kiln simulator: Snapmaker's stock U1 system (its rootfs as shipped) on a
# QEMU virt board, as PAXX's scripts/dev/qemu.sh boots it: virtio GPU at
# the panel's 480x320, virtio multitouch, the data disk from make-disk.sh.
# Its screen (gui) talks to the host's Moonraker through the bridge;
# screen.py shows it and takes touches (screen-qmp.sock; qmp.sock is free
# for anything else).
# Env: U1S_DIR (rootfs.img, kernel, disk.img; default /data/dev/u1-stock-sim),
# U1S_MOONRAKER (host:port seen from the guest, default 10.0.2.2:7125),
# U1S_EMMC, U1S_KERNEL: the whole eMMC and its boot chain (README, "The eMMC").
# RESET=1 remakes the data disk (Snapmaker's first-boot wizard again).
# U1S_KLIPPY=1 (run-klippy.sh): Snapmaker's own klippy and Moonraker run in
# the VM, on the emulated boards: their serial lines are virtio console
# ports (hvc0 main, hvc1-4 heads) to U1S_DIR/mcu0-4.sock (mculink.py, to
# the boards); the VM's Moonraker is 127.0.0.1:U1S_MR_PORT (default 7525);
# 4 cores as the RK3562 has (U1S_SMP; the gui-only VM keeps PAXX's 2).
set -e
HERE="$(cd "$(dirname "$0")" && pwd)"
DIR="${U1S_DIR:-/data/dev/u1-stock-sim}"
# U1S_KERNEL: another kernel (the eMMC's stock system partitions are zstd
# squashfs, which PAXX's build can't read: see README, "The eMMC").
KERNEL="${U1S_KERNEL:-$DIR/kernel-open-6.1-20260112-d688db2-vmlinuz}"
KERNEL_URL=https://github.com/Snapmaker-U1-Extended-Firmware/base-kernel/releases/download/20260112-d688db2/kernel-open-6.1-20260112-d688db2-vmlinuz
KERNEL_SHA256=2ebcebbc4b524e76e3a3ff9fef704478853f2d90e4d273221dfc4a5e0dfe5498
cd "$DIR"
if [ ! -f "$KERNEL" ]; then
    wget -q -O "$KERNEL.tmp" "$KERNEL_URL"
    echo "$KERNEL_SHA256  $KERNEL.tmp" | sha256sum -c --quiet
    mv "$KERNEL.tmp" "$KERNEL"
fi
[ -n "$U1S_EMMC" ] || [ -f rootfs.img ] || { echo "no $DIR/rootfs.img (stock rootfs squashfs)"; exit 1; }
MR="${U1S_MOONRAKER:-10.0.2.2:7125}"
# U1S_EMMC=<unpacked update.img>: the printer's whole eMMC (emmc.img: both
# slots, misc, oem, userdata) and its boot chain's stand-in (u1boot.py)
# instead of the rootfs image and the data disk.
# A slot with Kiln OS's U1 image starts its own kernel, through an initramfs
# that names the boards' serial lines as the printer does (u1boot.py).
DISK=disk.img
OEMOFF=$((128 << 20))
if [ -n "$U1S_EMMC" ]; then
    DISK=emmc.img
    OEMOFF=$((0x156000 * 512))
fi
if [ ! -f $DISK ] || [ -n "$RESET" ]; then
    "$HERE/make-disk.sh" $DISK "$MR"
else
    # the sim's files on oem as this checkout has them, and this start's
    # Moonraker (the disk keeps everything else: gui's settings, the wizard)
    OEM="$DISK?offset=$OEMOFF"
    e2fsck -p "$OEM" >/dev/null 2>&1 || true
    put() { debugfs -w -R "rm $2" "$OEM" >/dev/null 2>&1 || true; debugfs -w -R "write $1 $2" "$OEM" >/dev/null 2>&1; }
    T="$(mktemp)"
    echo "$MR" > "$T"
    put "$T" /sim/moonraker
    rm -f "$T"
    put "$HERE/oem/sim/moonraker-bridge.py" /sim/moonraker-bridge.py
    # an update clears the overlay and the flag that turns it on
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
fi
APPEND="console=ttyAMA0,115200 earlycon=pl011,mmio32,0x09000000"
APPEND="$APPEND systemd.volatile=overlay ro rootwait rootfstype=squashfs"
APPEND="$APPEND storagemedia=emmc androidboot.storagemedia=emmc androidboot.mode=normal androidboot.verifiedbootstate=orange vertype=rel"
# the slot and its root: the boot chain's (u1boot.py) with the eMMC
[ -n "$U1S_EMMC" ] || APPEND="$APPEND root=/dev/vda android_slotsufix=_a"
APPEND="$APPEND androidboot.fwver=ddr-v1.07-6e9ae14bbb,bl31-v1.21,bl32-v1.07,uboot-3ed3e17641-12/30/2025"
APPEND="$APPEND video=Virtual-1:480x320 net.ifnames=0 initcall_blacklist=rockchip_drm_init"
rm -f qmp.sock screen-qmp.sock serial.sock
FWD=hostfwd=tcp:127.0.0.1:${U1S_SSH:-7422}-:22
EXTRA=()
# a USB stick in the printer's port: an image file
[ -z "$U1S_USB$U1S_BOARDS" ] || EXTRA+=(-device qemu-xhci,id=usb)
[ -z "$U1S_USB" ] || EXTRA+=(-drive "if=none,id=stick,file=$U1S_USB,format=raw"
    -device usb-storage,bus=usb.0,port=3,drive=stick)
# U1S_BOARDS=<dir of mcu/usbboards.py>: the MCU boards on USB, the heads on a
# hub's ports 1-4 as in the printer (needs QEMU's usb-redir)
if [ -n "$U1S_BOARDS" ]; then
    EXTRA+=(-device usb-hub,bus=usb.0,port=1)
    for b in main:2 e0:1.3 e1:1.4 e2:1.2 e3:1.1; do
        EXTRA+=(-chardev "socket,id=usb-${b%:*},path=$U1S_BOARDS/usb-${b%:*}.sock,reconnect-ms=1000"
                -device "usb-redir,bus=usb.0,port=${b#*:},chardev=usb-${b%:*}")
    done
fi
SMP=${U1S_SMP:-2}
if [ -n "$U1S_KLIPPY" ]; then
    # klippy's turn too: the RK3562's four cores
    SMP=${U1S_SMP:-4}
    FWD="$FWD,hostfwd=tcp:127.0.0.1:${U1S_MR_PORT:-7525}-:7125"
    EXTRA+=(-device virtio-serial-device)
    for i in 0 1 2 3 4; do
        EXTRA+=(-chardev "socket,id=mcu$i,path=$DIR/mcu$i.sock,reconnect-ms=1000"
                -device "virtconsole,chardev=mcu$i,name=kiln.mcu$i")
    done
fi
# U1S_TIMESCALE=N: the SoC's clock runs N times slower than the wall.
# Emulated arm64 code is a few times slower than the RK3562, so klippy
# misses its deadlines at full speed (homing: "Timer too close").  The
# device tree names a timer N times faster than it is, the guest's
# seconds get N times longer, and the guest software stays as shipped.
# Whatever talks to the VM has to run at 1/N too (run-klippy.sh does).
TS=${U1S_TIMESCALE:-1}
if [ "$TS" != 1 ]; then
    qemu-system-aarch64 -machine virt,dumpdtb=virt.dtb -cpu cortex-a57 \
        -smp "$SMP" -m 1024 -display none -nic none >/dev/null
    HZ=$(fdtget -t u virt.dtb /timer clock-frequency 2>/dev/null || echo 62500000)
    fdtput -t u virt.dtb /timer clock-frequency $((HZ * TS))
    EXTRA+=(-dtb virt.dtb)
fi
ARGS=(-machine virt -cpu cortex-a57 -smp "$SMP" -m 1024
    -display none
    -chardev socket,id=ser,path=serial.sock,server=on,wait=off,logfile=serial.log
    -serial chardev:ser
    -qmp unix:qmp.sock,server=on,wait=off
    -qmp unix:screen-qmp.sock,server=on,wait=off
    -global virtio-mmio.force-legacy=false
    -device virtio-gpu-device,xres=480,yres=320
    -device virtio-multitouch-device
    -kernel "$KERNEL"
    -netdev user,id=net0,"$FWD"
    -device virtio-net-device,netdev=net0
    "${EXTRA[@]}")
if [ -n "$U1S_EMMC" ]; then
    exec python3 "$HERE/u1boot.py" run emmc.img --append "$APPEND" -- qemu-system-aarch64 "${ARGS[@]}"
fi
exec qemu-system-aarch64 "${ARGS[@]}" -append "$APPEND" \
    -drive if=none,file=disk.img,format=raw,id=hd1 -device virtio-blk-device,drive=hd1 \
    -drive if=none,file=rootfs.img,format=raw,readonly=on,id=hd0 -device virtio-blk-device,drive=hd0
