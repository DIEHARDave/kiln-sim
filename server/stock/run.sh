#!/bin/sh
# Stock FLSun T1 host on a QEMU virt board: the factory eMMC image
# (emmc.img, never written) under a throwaway qcow2 layer, a 480x272
# virtio-gpu framebuffer (/dev/fb0) and a virtio multitouch panel as
# /dev/input/event1 for tslib, as on the real board: the virtio keyboard
# (PCI slot 4) probes first and takes event0. highmem=off: no LPAE kernel.
# fbcon=map:9: no kernel console on the screen (the T1 kernel has none).
#
# The mainboard: the sim's kiln-flsun-t1 machine (qemu/hw/arm/kiln_flsun.c)
# running mcu-flash.bin, a dump of a stock T1 Pro's MCU flash (MKS boot
# loader + Klipper v0.10.0-439), at wall time for FLSun's klippy. icount
# shift=0 gives the chip's clock one instruction a nanosecond, so the
# firmware never falls behind its own timers (a larger shift, as auto picks,
# starves its 20 kHz fan PWM: "Timer too close"), and sleep=on with the idle
# jump (KILN_IDLE_WFI) skips idle time. KILN_VCLOCK holds the jumps to the
# wall clock (never ahead of it, as klippy expects) and cuts a wait short
# when klippy's bytes arrive. Without it the clock races ahead (a stats
# message per main-loop pass); host-clock idling instead (sleep=on, no jump)
# is late by the host's wake-up delay: "Rescheduled timer in the past".
# ICOUNT and IDLE_WFI override. Its USART3 is a TCP socket (MCU_PORT); the
# host board sees it as a USB serial adapter, which guest-setup.sh's udev
# rule names like the T1's CH340. nodelay=on on both ends: with Nagle, each
# reply waits ~40 ms for an ACK (a 45 ms round trip; FLSun's klippy reads the
# identify data in 40-byte requests and gives up after 5 s).
#
# RESET=1 starts again from the factory image.
# STOCK_DIR holds emmc.img, zImage and mcu-flash.bin (README.md: Build); the
# guest's throwaway layer, QEMU's monitor socket and the MCU's log go there.
# QEMU: the host board's qemu-system-arm (needs user networking);
# MCU_QEMU: the sim's build with the kiln-flsun-t1 machine.
cd "${STOCK_DIR:?set STOCK_DIR}"
Q=${QEMU:-qemu-system-arm}
MQ=${MCU_QEMU:-$HOME/workspace/qemu-kiln/build/qemu-system-arm}
K=${KERNEL:-$PWD/zImage}
MCU_PORT=${MCU_PORT:-7390}
if [ "${RESET:-0}" = 1 ] || [ ! -f run.qcow2 ]; then
    rm -f run.qcow2
    qemu-img create -q -f qcow2 -b emmc.img -F raw run.qcow2
fi
mcu=
if [ -f mcu-flash.bin ]; then
    KILN_VCLOCK=$PWD/mcu.vclock KILN_IDLE_WFI=${IDLE_WFI:-1} \
    "$MQ" -M kiln-flsun-t1 -icount "${ICOUNT:-shift=0,align=off,sleep=on}" \
        -kernel mcu-flash.bin -display none -monitor none \
        -serial tcp:127.0.0.1:$MCU_PORT,server=on,wait=off,nodelay=on \
        -d unimp,guest_errors -D mcu-qemu.log &
    mcu=$!
    trap 'kill $mcu 2>/dev/null' EXIT INT TERM
fi
"$Q" -M virt,highmem=off -cpu cortex-a7 -smp 2 -m 768 -nographic \
    -kernel "$K" \
    -append "console=ttyAMA0 root=PARTUUID=614e0000-0000-4b53-8000-1d28000054a9 rw rootwait net.ifnames=0 video=Virtual-1:480x272 fbcon=map:9" \
    -drive file=run.qcow2,if=none,id=emmc,format=qcow2 \
    -device virtio-blk-pci,drive=emmc,addr=0x2 \
    -device virtio-gpu-pci,xres=480,yres=272,addr=0x3 \
    -device virtio-keyboard-pci,addr=0x4 \
    -device virtio-multitouch-pci,addr=0x5 \
    -device qemu-xhci,id=xhci,addr=0x6 \
    -chardev socket,id=mcu,host=127.0.0.1,port=$MCU_PORT,reconnect-ms=1000,nodelay=on \
    -device usb-serial,bus=xhci.0,chardev=mcu \
    -netdev user,id=n0,hostfwd=tcp::7380-:80,hostfwd=tcp::7322-:22,hostfwd=tcp::7325-:7125 \
    -device virtio-net-pci,netdev=n0,addr=0x7 \
    -monitor unix:monitor.sock,server,nowait \
    "$@"
