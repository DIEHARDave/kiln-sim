# The stock system on a QEMU board

The Screen card's **Stock** pill shows the printer maker's own system,
running unchanged on an emulated host board. For now that is the FLSun T1
(FLSun 1.0.9.8): Debian 10, FLSun's Klipper and Moonraker, and FLSun's own
touchscreen program (`TUI`).

```
FLSun's factory image ── eMMC image (emmc.img, never written)
                            └─ run.img (the working copy, written like the T1's eMMC)
standin.py ── reads run.img like the T1's boot chain, picks what to start
QEMU virt board (Cortex-A7, 2 cores, 768 MB) ── virtio-gpu 480x272 = /dev/fb0
                                              ── virtio multitouch = /dev/input/event1
                                              ── user network: :7380 web, :7322 ssh, :7325 Moonraker
                                              ── USB serial ── TCP :7390 ── kiln-flsun-t1 (the mainboard)
                                              ── USB stick (usb.sh, hotplugged through the QEMU monitor)
                                              ── microSD slot (sdhci + sd-card, cards changed through the monitor)
                                              ── eMMC (sdhci + emmc), watchdog (i6300esb), reboot-mode register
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
  `printer.cfg` is unchanged: the adapter carries the T1's CH340 strings
  (`1a86`, `USB Serial`; QEMU patch 0011), so it gets the same
  `/dev/serial/by-id` name, and the kernel has a fixed 45 C `soc-thermal`
  zone (`kernel/0001-*.patch`) for FLSun's `[temperature_sensor host]`.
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

- Boot chain: `standin.py` stands in for the T1's loader and U-Boot (see
  "Updates and recovery" below). Every kernel the T1 would start is replaced
  by the virt kernel; the command line, ramdisk and root filesystem are the
  image's own.

Not modelled: Wi-Fi, the camera, the backlight, and `gpio108`. `TUI` carries
on without them.

## Build

On a build host with an ARM cross compiler (`gcc-arm-linux-gnueabihf`):

```
# the kernel: mainline (v7.3 tested) with kernel/*.patch and virt.config
git am server/stock/kernel/*.patch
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

`run.sh` needs the host QEMU with the sim's patches (`QEMU`, default
`~/workspace/qemu-kiln/build-host/qemu-system-arm`: `qemu/setup.sh`, then
`configure --target-list=arm-softmmu --enable-slirp`), plus `dtc`,
`python3-libfdt`, mtools and `debugfs`. `RESET=1` copies `emmc.img` to
`run.img` again and pulls the stick out.

The first start takes a few minutes: FLSun's `rc.local` runs before the
screen. After that, open the Screen card's **Stock** pill. On a fresh image,
install the DeltaKit Remote Screen in the guest once (`ssh -p 7322 pi@host`,
password `1`, then its README's install steps); it lives in `run.img`.

With `mcu-flash.bin` in `STOCK_DIR`, `run.sh` starts the mainboard
(`MCU_QEMU`: a native build with the Kiln machines, `qemu/setup.sh`) next to
the host board; its log is `mcu-qemu.log`. Without it the host runs alone and
FLSun's screen reports the printer as disconnected.

### Flashing the mainboard

The mainboard starts from its whole flash, as the real one: the MKS boot
loader at 0x08000000 first (`KILN_BOOTLOADER`), then the Klipper at
0x08007000. `run-mcu-flash.bin` is that flash (a copy of `mcu-flash.bin`,
`KILN_MCU_FLASH`); what the boot loader writes to it stays over restarts.
At power on the boot loader looks at the mainboard's microSD card (SDIO)
and flashes `Robin_nano35.bin` off it, renaming it `ROBIN_NANO35.CUR`.

- **Stock to mainline, as a user does it**: put an empty mainboard card in,
  stop Klipper in the guest, run Klipper's `spi_flash` with the T1 board
  definition (`FLSUN_klipper/tools/t1_spi_flash.py`): it writes the card
  over SPI through the running firmware. Then **Power cycle**. A reset is
  not enough: a card put in SPI mode stays there until it loses power, so
  the boot loader can't read it, as on the real board.
- **Without the guest**: a **Mainline Klipper** or **Stock mainboard
  firmware** card, **Put in**, **Power cycle**.
- **Back to as it came**: `run-mcu-flash.bin` is made again from
  `mcu-flash.bin` at the power cycle. `RESET=1 run.sh` does the same.

Checked: spi_flash from the guest (stock v0.10 to mainline v0.13), and
mainline back to stock off a card, byte for byte as the dump.

The boot loader's delays poll SysTick: `kiln_flsun.c` sends the clock to
the next timer event when it sees a poll, as Klipper's idle loop does
(otherwise, at icount shift=0, a 100 ms delay took about 6 s).

## USB stick

```
export STOCK_DIR=/data/dev/flsun-stock-sim
server/stock/usb.sh make $STOCK_DIR/stick.img 64 FILE...   # MBR + FAT32, files in its root
server/stock/usb.sh insert $STOCK_DIR/stick.img             # ro: read-only
server/stock/usb.sh eject                                   # pulled without unmounting
server/stock/usb.sh status
```

`make` needs `sfdisk` and mtools. One stick at a time. An inserted stick
stays in over reboots and restarts of `run.sh` (`stick.json`). Sticks go in
through a link with a plain name (`stick-plugged.img`): QEMU's option lines
can't take spaces or commas in a path.

### From the page

The Storage card has the same as a **USB stick** row, and a
**microSD card** row (see below), through
`media.py` (`/stock-media/` on the dev server, port `KS_STOCK_MEDIA`,
7381):

```
STOCK_DIR=/data/dev/flsun-stock-sim server/stock/media.py
```

- A library of sticks in `STOCK_DIR/media/sticks/`. **New stick** makes one
  of a type: empty, **Kiln OS install, full backup** (`T1update.zip`, 16 GB:
  the installer backs up the whole eMMC to it) or **Kiln OS install, settings
  backup only** (`T1update.zip` and `KILN-NO-BACKUP.txt`, 4 GB), from the build
  there is now (`KS_STOCK_BUILDS`: colon-separated paths, default the
  kiln-os-t1 tree's `T1update.zip`).
- Files: uploaded from the page, or a build copied from the server.
- **Plug in** / **Pull out** (usb.sh). A stick that is plugged in is not
  changed: the guest has it mounted.
- **Reset to clean** puts a stick back as it was made: what the printer or
  an installer wrote to it (backups, logs) is erased. **Save as clean** makes
  the stick as it is now the state Reset goes back to. Clean states are
  sparse copies in `media/sticks/.clean/`.
- Cards the same way, in `media/cards/`: **Blank**, or **Kiln OS first
  boot** (`flsunt1-sdcard.img.xz` written to it, as a computer writes it; 8,
  16 or 32 GB: QEMU's SD cards are a power of 2). **Put in** / **Take out**
  through the monitor (`change sdcard`, `eject -f sdcard`; `sdcard.json`
  keeps it in over restarts); **lock switch** is the card's write protect.
  The row shows whether the boot ROM finds a loader on the card, and its
  partitions.

- **Mainboard microSD** cards the same way, in `media/mcucards/` (FAT32 as
  sticks): **Empty**, **Mainline Klipper** (`KS_MCU_KLIPPER`, a klipper.bin
  linked at 0x08007000) or **Stock mainboard firmware** (the app cut from
  `mcu-flash.bin`), each as `Robin_nano35.bin`, scrambled as the MKS boot
  loader takes it (`scripts/update_mks_robin.py`). **Put in** / **Take out**
  through the mainboard's QMP (`qom-set /machine sdcard`; `mcucard.json`).
- **Mainboard flash** shows the Klipper version in the mainboard's flash
  (from its data dictionary) and whether it is as the board came, with
  **Power cycle** (`POST /power-cycle`: SIGUSR1 to `standin.py`) and **Back
  to as it came** (`POST /mcu-reset`).
- **Mainboard transfers**: **Emulated (exact)**, the default, or **Simulated
  (fast)** (`POST /transfers`, kept in `mcu-transfers.json`). Emulated, a
  tool in the guest reads the mainboard's flash over the serial link (about
  25 minutes for the 512 KB) and writes card files through the card's
  software SPI pins (minutes each). Simulated, a tool that asks does it
  through `media.py`'s `/mainboard/` calls instead: the flash, chip ID and
  option bytes from the running board (QMP `pmemsave`), files on and off the
  card in its slot (mtools), and a board reset (QMP `system_reset`). The
  guest finds them at the URL in its device tree's `/chosen/kiln-sim,media`
  (`standin.py` puts `http://10.0.2.2:7381` there). Each card call leaves the
  card in SPI mode (the machine property `sdcard-spi`), as real SPI access
  does, so the boot loader still only flashes from it after a power cycle.
  For testing a process around the transfers (an update's steps, screens,
  power cycle and checks); Emulated stays the full test.

A user service runs it on ai-apps (`kiln-sim-stock-media`). The image stays a
plain disk image: mtools reads it back (`mdir -i stick.img@@1M ::`) once it is
ejected.

## Updates and recovery

`standin.py` runs the board and does what the T1's boot chain would do at
every start, reading `run.img` as the T1 reads its eMMC, and the microSD
card in the slot:

1. The boot ROM: the RV1109's tries the card before the eMMC. A card with
   Rockchip's loader at sector 64 starts the printer (Kiln OS's first-boot
   card); a blank card doesn't, and the eMMC does. That loader's U-Boot
   works on mmc 1 (the card) when the card holds a Rockchip image, else on
   mmc 0 (the eMMC), as Rockchip's `rkimg_bootdev`.
2. Kiln OS's U-Boot in `uboot` (p1): run `boot.scr` from p4 first (its
   `bootcmd`), with a small hush interpreter (`setenv`, `test`, `if`, `mmc`,
   `mw`, `env import`, `load`, `part uuid`, `fdt`, `source`, `bootz`). Slot
   state is read from misc as Kiln's U-Boot reads it.
3. Recovery: the reboot-mode register says recovery (`reboot recovery`
   writes `0x5242C303` through the kernel's `syscon-reboot-mode`, at
   `0x6FFFF000`), or misc holds a `boot-recovery` message: start the
   `recovery` partition's FIT. So with a Kiln OS card in the slot, a
   `reboot recovery` starts Kiln OS from the card, not FLSun's recovery.
4. Otherwise the `boot` partition's FIT.

In Linux the eMMC is `mmcblk0` and the card `mmcblk1` (the card's
controller is after the eMMC's), as Kiln OS's kernel names them on a T1.
FLSun's kernel isn't run, so how it names them with a card in is not
modelled.

The kernel each choice would start is replaced by the virt kernel. Its
bootargs (the FIT's resource device tree, or the script's `fdt set`) and its
ramdisk go to QEMU. The board's device tree takes the model and compatible
of the tree the T1 would have used, since installers check them. A guest
`reboot` (or a watchdog reset) ends QEMU; `standin.py` reads the
reboot-mode register and starts again.

So the Kiln OS USB installer runs as on a T1: insert a stick with
`T1update.zip` (and `KILN-NO-BACKUP.txt` to skip the backup), unzip it in
the guest and run `update.sh`. Stage 1 writes the installer FIT to p4 and
reboots to recovery, stage 2 installs Kiln OS, and the next start runs
Kiln's `boot.scr` into slot A. Updates work the same way:
`kiln-flsun-update --reboot flsunt1-system.ext4.xz <sha256>` writes the
other slot, the next start is a trial (`kiln_guard=1`), and printer-health
confirms it. A trial that never finishes start-up is reset by the board's
watchdog (Kiln's `S00kiln-boot-wdt` feeds `/dev/watchdog`, here the
`i6300esb`); after two, Kiln's `boot.scr` goes back to the old slot and
notes `kiln_failed`. The SoC watchdog the slot's script arms before the
kernel is only logged, so a kernel that hangs before user space is not
reset.

Tested 2026-12-22 with Kiln OS v1.3.0+33 (`T1update.zip`, stick without a
backup): the USB install from FLSun's system, slot A to Klipper `ready`, an
update into slot B confirmed, and an update into slot A whose start-up
guard was cut to 20 s (`/etc/default/kiln-boot-wdt`): two watchdog resets,
then back to slot B with `kiln_failed=a`.
