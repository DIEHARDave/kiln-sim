# The stock system on a QEMU board

The Screen card's **Stock** pill shows the printer maker's own system,
running unchanged on an emulated host board. For now that is the FLSun T1
(FLSun 1.0.9.8): Debian 10, FLSun's Klipper and Moonraker, and FLSun's own
touchscreen program (`TUI`).

```
FLSun's factory image ── eMMC image (emmc.img, never written)
                            └─ run.qcow2 (throwaway layer)
QEMU virt board (Cortex-A7, 2 cores, 768 MB) ── virtio-gpu 480x272 = /dev/fb0
                                              ── virtio multitouch = /dev/input/event1
                                              ── user network: :7380 web, :7322 ssh, :7325 Moonraker
                                              ── USB serial ── TCP :7390 ── kiln-flsun-t1 (the mainboard)
                                              ── USB stick (usb.sh, hotplugged through the QEMU monitor)
DeltaKit Remote Screen (in the guest, /screen/) ── /stock-host/screen/ (the page's server) ── iframe in the bezel
```

- There is no QEMU model of the T1's Rockchip RV1109, so the board is
  QEMU's `virt` with a mainline kernel built for it (`virt.config`). Everything
  above the kernel is FLSun's, byte for byte: the eMMC image has FLSun's
  partition table and partitions from the factory image.
- `TUI` draws with Qt's `linuxfb` on `/dev/fb0` and reads touches through
  tslib on `/dev/input/event1` with FLSun's `/etc/pointercal`. The board gives
  it both: the virtio keyboard (PCI slot 4) probes first and takes `event0`,
  so the multitouch panel (slot 5) is `event1`.
- The DeltaKit Remote Screen is installed in the guest the way a user
  installs it on a real T1. It reads `/dev/fb0` and writes touches to
  `event1` through FLSun's calibration, so nothing in FLSun's system is
  changed to make the screen work in the page.
- The mainboard is the sim's own `kiln-flsun-t1` machine (native QEMU,
  `qemu/hw/arm/kiln_flsun.c`) running a dump of a stock T1 Pro's MCU flash
  (`mcu-flash.bin`: MKS boot loader + FLSun's Klipper v0.10.0-439), so
  FLSun's Klipper talks to the firmware it shipped with. Its USART3 is a TCP
  socket that the host board sees as a USB serial adapter. FLSun's
  `printer.cfg` is unchanged: `guest-setup.sh` names the adapter like the
  T1's CH340 and gives Klipper a SoC temperature.
- Timing: FLSun's klippy runs on wall time, so the chip does too. `run.sh`
  runs it with `-icount shift=0,align=off,sleep=on` and `KILN_VCLOCK` (see
  its header): Klipper reaches `ready` at 72.00 MHz and `G28` homes to the
  factory calibration's top. The link is a TCP socket with `nodelay=on` at
  both ends (with Nagle each round trip took about 45 ms, and FLSun's klippy
  then needed nearly its 5 s limit for the identify). The host board may
  connect before the firmware turns its USART on: the machine then tells the
  chardev to look for input again when the firmware does (`usart_write`).

- USB sticks: `usb.sh` plugs a disk image into the host board's USB port
  and pulls it out again, through QEMU's monitor. FLSun's own udev rules and
  `/etc/um` mount it, as on the T1, under
  `/home/pi/printer_data/gcodes/USB-DISKA` (the kernel has codepage 936 for
  FLSun's mount options).

Not modelled: FLSun's boot loader, Rockchip's U-Boot and the recovery
partition (the kernel boots straight from `-kernel`), Wi-Fi, the camera, the
backlight, and `gpio108`. `TUI` carries on without them.

## Build

On a build host with an ARM cross compiler (`gcc-arm-linux-gnueabihf`):

```
# the kernel: mainline (v7.3 tested) with virt.config
make ARCH=arm CROSS_COMPILE=arm-linux-gnueabihf- O=out multi_v7_defconfig
scripts/kconfig/merge_config.sh -m -O out out/.config server/stock/virt.config
make ARCH=arm CROSS_COMPILE=arm-linux-gnueabihf- O=out olddefconfig zImage
cp out/arch/arm/boot/zImage $STOCK_DIR/zImage

# the eMMC image, from FLSun's factory image (T1_1.0.9.8-*.img) and a stock
# eMMC backup's GPT (first 229376 sectors and last 34), with Kiln OS's
# kiln-flsun-factory tool (KILN_FACTORY_TEST_DISK = a loop device)
server/stock/make-emmc.sh FACTORY.img BOOTCHAIN.img BACKUP_GPT.img $STOCK_DIR/emmc.img
```

## Run

```
STOCK_DIR=/data/dev/flsun-stock-sim server/stock/run.sh   # RESET=1: back to factory
```

The first start takes a few minutes: FLSun's `rc.local` runs before the
screen. After that, open the Screen card's **Stock** pill. On a fresh image,
install the DeltaKit Remote Screen in the guest once (`ssh -p 7322 pi@host`,
password `1`, then its README's install steps); it lives in `run.qcow2`.
Then connect the mainboard once (also kept in `run.qcow2`):

```
ASKPASS=/path/to/script-that-prints-1 server/stock/guest-setup.sh
```

With `mcu-flash.bin` in `STOCK_DIR`, `run.sh` starts the mainboard
(`MCU_QEMU`: a native build with the Kiln machines, `qemu/setup.sh`) next to
the host board; its log is `mcu-qemu.log`. Without it the host runs alone and
FLSun's screen reports the printer as disconnected.

## USB stick

```
export STOCK_DIR=/data/dev/flsun-stock-sim
server/stock/usb.sh make $STOCK_DIR/stick.img 64 FILE...   # MBR + FAT32, files in its root
server/stock/usb.sh insert $STOCK_DIR/stick.img             # ro: read-only
server/stock/usb.sh eject                                   # pulled without unmounting
server/stock/usb.sh status
```

`make` needs `sfdisk` and mtools. One stick at a time. The image stays a
plain disk image: mtools reads it back (`mdir -i stick.img@@1M ::`) once it is
ejected.
