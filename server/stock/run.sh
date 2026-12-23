#!/bin/sh
# Stock FLSun T1 host: the factory eMMC image on the stand-in board
# (standin.py: QEMU's virt board, started as the T1's boot loader would start
# it, one QEMU run per boot), with the sim's emulated T1 mainboard.
#
# run.img is the board's eMMC: a sparse copy of emmc.img (never written),
# which the boot loader stand-in reads and writes between runs.
# run-mcu-flash.bin is the mainboard's flash in the same way (a copy of
# mcu-flash.bin, the MKS boot loader and the board's own Klipper, which
# the boot loader rewrites from the board's microSD card at power on).
# RESET=1 starts both again from the factory images, nothing plugged in.
#
# STOCK_DIR holds emmc.img, zImage and mcu-flash.bin (README.md: Build);
# run.img, the sockets (monitor.sock for usb.sh, qmp.sock) and the logs go
# there. standin.py reads QEMU (the host board's qemu-system-arm: user
# networking and the usb-serial strings, qemu/patches/0011), MCU_QEMU (with
# the kiln-flsun-t1 machine), KERNEL, MCU_PORT, HWID_ADC, ICOUNT, IDLE_WFI.
#
# The mainboard runs at wall time for the host's klippy. icount shift=0
# gives the chip's clock one instruction a nanosecond, so the firmware never
# falls behind its own timers (a larger shift, as auto picks, starves its
# 20 kHz fan PWM: "Timer too close"), and sleep=on with the idle jump
# (KILN_IDLE_WFI) skips idle time. KILN_VCLOCK holds the jumps to the wall
# clock (never ahead of it, as klippy expects) and cuts a wait short when
# klippy's bytes arrive. Without it the clock races ahead (a stats message
# per main-loop pass); host-clock idling instead (sleep=on, no jump) is late
# by the host's wake-up delay: "Rescheduled timer in the past". Its USART3 is
# a TCP socket (MCU_PORT) with nodelay=on on both ends: with Nagle, each
# reply waits ~40 ms for an ACK (a 45 ms round trip; FLSun's klippy reads the
# identify data in 40-byte requests and gives up after 5 s). The mainboard
# keeps running over the host's restarts, as on the printer; a power
# cycle (SIGUSR1, media.py's /power-cycle) restarts both.
set -e
cd "${STOCK_DIR:?set STOCK_DIR}"
if [ "${RESET:-0}" = 1 ] || [ ! -f run.img ]; then
    rm -f run.img stick.json mcucard.json run-mcu-flash.bin
    cp --sparse=always emmc.img run.img
fi
exec python3 "$(dirname "$(readlink -f "$0")")/standin.py"
