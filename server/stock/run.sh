#!/bin/sh
# Stock FLSun T1 host on a QEMU virt board: the factory eMMC image
# (emmc.img, never written) under a throwaway qcow2 layer, a 480x272
# virtio-gpu framebuffer (/dev/fb0) and a virtio multitouch panel as
# /dev/input/event1 for tslib, as on the real board: the virtio keyboard
# (PCI slot 4) probes first and takes event0. highmem=off: no LPAE kernel.
# fbcon=map:9: no kernel console on the screen (the T1 kernel has none).
# RESET=1 starts again from the factory image.
# STOCK_DIR holds emmc.img and zImage (README.md: Build); the guest's
# throwaway layer and QEMU's monitor socket go there too.
cd "${STOCK_DIR:?set STOCK_DIR}"
Q=${QEMU:-qemu-system-arm}
K=${KERNEL:-$PWD/zImage}
if [ "${RESET:-0}" = 1 ] || [ ! -f run.qcow2 ]; then
    rm -f run.qcow2
    qemu-img create -q -f qcow2 -b emmc.img -F raw run.qcow2
fi
exec "$Q" -M virt,highmem=off -cpu cortex-a7 -smp 2 -m 768 -nographic \
    -kernel "$K" \
    -append "console=ttyAMA0 root=PARTUUID=614e0000-0000-4b53-8000-1d28000054a9 rw rootwait net.ifnames=0 video=Virtual-1:480x272 fbcon=map:9" \
    -drive file=run.qcow2,if=none,id=emmc,format=qcow2 \
    -device virtio-blk-pci,drive=emmc,addr=0x2 \
    -device virtio-gpu-pci,xres=480,yres=272,addr=0x3 \
    -device virtio-keyboard-pci,addr=0x4 \
    -device virtio-multitouch-pci,addr=0x5 \
    -device qemu-xhci,id=xhci,addr=0x6 \
    -netdev user,id=n0,hostfwd=tcp::7380-:80,hostfwd=tcp::7322-:22,hostfwd=tcp::7325-:7125 \
    -device virtio-net-pci,netdev=n0,addr=0x7 \
    -monitor unix:monitor.sock,server,nowait \
    "$@"
