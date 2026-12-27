# The U1's stock screen on a QEMU board

With the stock firmware picked (`?printer=u1&build=stock`, emulated), the
Screen card's **Stock** pill shows Snapmaker's own screen program (`gui`,
LVGL, closed source, aarch64) running on Snapmaker's stock system. It
drives this printer: its Moonraker and the emulated U1's klippy.

```
Snapmaker's firmware (U1_2.2.0.262_..._upgrade.bin, public download)
  └─ rootfs.img (squashfs; firmware.sh unpacks it, repacked xz: the kernel has no zstd)
QEMU virt board (Cortex-A57, 2 cores, 1 GB) ── virtio-gpu 480x320 = /dev/dri/card0 (gui draws here)
  kernel: base-kernel (open)   ── virtio multitouch = /dev/input/event0
                                ── user network (eth0, DHCP): the bridge's way to the host
                                ── disk.img (make-disk.sh): misc, oem, userdata
gui ── moonraker.sock ── moonraker-bridge.py (in place of Moonraker) ── ws://10.0.2.2:<port>/websocket
                                                                         = the sim's Moonraker (server/)
screen.py (host) ── QMP screendump / input-send-event ── /u1-stock-host/screen/ ── iframe in the bezel
```

- Everything in the root file system is Snapmaker's. The sim's changes sit in
  the overlay's upper layer on the oem partition (`/oem/.debug` keeps the
  overlay across boots, as on a printer in debug mode):
  - `/etc/init.d/S60klipper`: nothing (klippy runs in the sim);
  - `/etc/init.d/S61moonraker`: starts the bridge instead of Moonraker;
  - `/etc/network/interfaces.d/eth0`: DHCP on the virt board's network card.
- `gui` talks to Moonraker only through `moonraker.sock` (JSON-RPC, each
  message ending in ETX). The bridge turns each message into a websocket
  message to the host's Moonraker, and back. `/oem/sim/moonraker` holds
  host:port (the page's stack: 10.0.2.2:7125; the tests': 10.0.2.2:7225).
- Touch: `gui` reads the panel's values as pixels (the real chsc6x reports
  pixels), so screen.py sends pixels, not the 0-32767 QEMU scales to.
- The firmware stays private: nothing from it is in this repository.

## Setting it up (ai-apps)

```
mkdir -p /data/dev/u1-stock-sim && cd /data/dev/u1-stock-sim
U1S_FW=$PWD ~/src/kiln-sim-dev/server/u1stock/firmware.sh add <Snapmaker's .bin> stock
docker run --rm -v "$PWD":/w ubuntu:24.04 sh -c "apt-get -qq update && apt-get -qq install -y squashfs-tools && \
  unsquashfs -q -d /tmp/r /w/stock/rootfs.img && \
  mksquashfs /tmp/r /w/rootfs-xz.img -comp xz -noappend -quiet && chown $(id -u):$(id -g) /w/rootfs-xz.img"
truncate -s %4096 rootfs-xz.img && ln -sf rootfs-xz.img rootfs.img
cp ~/src/kiln-sim-dev/server/u1stock/*.service ~/.config/systemd/user/
systemctl --user daemon-reload && systemctl --user enable --now kiln-sim-u1stock kiln-sim-u1stock-screen
```

`run.sh` fetches the kernel on its first start and makes `disk.img`
(`RESET=1` makes a fresh one: the first-boot wizard again). Ports: screen.py
7480 (the tests' 7481, `KS_U1_STOCK_HOST`), guest ssh 127.0.0.1:7422 (stock
has no ssh server; the serial console is `serial.sock`, its log `serial.log`).

## Known

- Snapmaker's klippy in the sim is 2.1.0; this gui is 2.2.0's. Homing, the
  G-code console and the first-boot calibration's moves work across them.
- The first boot runs Snapmaker's wizard (language, region, terms, account,
  device calibration).

## Klippy in the VM (run-klippy.sh)

The same stock system can run its own klippy and Moonraker, unchanged, on
the emulated boards: the SoC as the printer has it, a step toward testing
the Kiln OS image the same way.

```
five native QEMU boards (kiln_u1.c), lockstep ── u1link.py: clock held to the wall's,
                                                 UARTs ── mcu0-4.sock
QEMU virt (4 cores) ── virtio console ports hvc0-4 ── /dev/ttyS6 + the hub's by-path names
  S60klipper (stock, after klippy/S60klipper's links) ── klippy ── Moonraker :7125
                                                                 = 127.0.0.1:7525
```

```
U1S_DIR=/data/dev/u1-vmk FW=<dir with u1-main.bin, u1-head.bin> RESET=1 ./run-klippy.sh
```

- Firmware: Snapmaker's 2.2.0 klippy needs 2.2.0 MCU firmware
  (stepper_set_phase_comp_config). The main board runs the stock 2.2.0
  image (at32f403a.bin from the .bin; its UART5 receive DMA is modeled),
  the heads the stock at32f415.bin: "Printer is ready", G28 homes. A 2.2.0
  head build from u1-klipper (ec74215d, Snapmaker's at32f415.config,
  `CONFIG_WANT_SC7A20=y`) works too.
- Pacing: the boards never run free (a busy board's clock would outrun the
  wall); u1link.py makes up lags under 20 ms at once and longer ones slowly
  (2% faster than the wall) rather than jumping the boards' clocks ahead. The VM's bytes go to the
  boards at the wall's time and never move their clocks (0.25 ms steps
  while the VM talks): a whole step per byte ran the clocks ahead through
  a burst, and the stock heads shut down in config with Timer too close.
- A port nobody reads loses what comes in (a closed tty's behavior): the
  boards' bytes never pile up for a klippy that opens it later.
- Run it on ai-apps2 (ai-apps is too loaded to hold five boards and the VM
  to the wall's time).
- Time scale: Python in the VM is about 4.6 times slower than on the real
  RK3562, and at wall speed klippy sends its homing steps too late (Timer
  too close). So the whole printer runs at 1/5 of wall time
  (U1S_TIMESCALE, default 5 here): run.sh hands the kernel a device tree
  whose timer is named 5 times faster than it is, and u1link.py paces the
  boards at 0.2. Nothing in the guest changes. G28 homes x, y and z in
  421 s of wall time, 84 s of the printer's. U1S_TIMESCALE=1 is wall time.
- When the machine under all this runs slow for a while (another VM on the
  same hypervisor, a suspended host), the VM's clock runs on and klippy gets
  less done per second: every process in the VM seems to need several times
  its CPU, and a motor command with 0.1 s to spare (the feeders') can come
  too late. `hostwatch.py` logs such spells to $U1S_DIR/hostwatch.log; look
  there before believing a Timer too close.
- Writes to the eMMC stop the whole guest, not only the program that
  writes: QEMU's SD card model moves the data with every other vCPU
  waiting. 1 MB stops it for about 0.15 s of the printer's time, 16 MB for
  about 2 s; the boards run on meanwhile, and a homing move then ends in
  `Communication timeout during homing`. The kernel writes a start's logs
  out some seconds after klippy is ready, so a test that homes right then
  should `sync` in the guest first. A printer's eMMC doesn't stop its CPU:
  such a fault says nothing about the firmware.
- Known: the VM's lava_io doesn't switch the boards'
  supplies yet; no RFID cards in the readers; the Peripherals card isn't
  wired (u1link.py has its controls; CONTROL_PORT).

## Kiln OS's own image

The image Kiln's Yocto build makes for the U1 starts here unmodified, from
the emulated eMMC, with the kernel of the same build:

```
fw/: rootfs.img (kiln-image-snapmakeru1 squashfs), boot.img
     (kiln-boot-snapmakeru1.img), uboot.img and misc.img of a stock .bin
U1S_DIR=$PWD U1S_EMMC=$PWD/fw \
    FW=<2.2.0 board firmware> RESET=1 .../run-klippy.sh
```

- u1boot.py knows a Kiln slot by its FIT's description and starts the kernel
  in that FIT (with `lz4`), so the kernel that runs is the one installed. A
  slot with Snapmaker's system in the same eMMC still starts U1S_KERNEL.
- kiln-initrd.sh makes an initramfs from the image's own BusyBox. It gives
  the emulated boards' serial lines the printer's names (/dev/ttyS6, the
  heads' by-path ports), then hands over to the kernel's own /init, Kiln's
  boot picker, or without one starts the slot's system. Its files are all
  under /sim, because a kernel with the picker has an initramfs of its own.
- The board firmware has to be 2.2.0 as well: u1-klipper ec74215d built from
  source works (main board and heads), and so do Snapmaker's own images out
  of a 2.2.0 .bin (at32f403a.bin as u1-main.bin, at32f415.bin as
  u1-head.bin). An older main board firmware ends in
  "Unknown command: stepper_set_phase_comp_config".
- Verified: slot trial and confirm, network, SSH, Moonraker, HelixScreen on
  the panel's 480x320, "Printer is ready", G28 (421 s of wall time at 1/5).
- Not covered: U-Boot, the FIT's device tree (the RK3562's), lava_io's
  GPIOs, Wi-Fi, sound, the camera.

## The eMMC and the boot chain (u1boot.py)

`U1S_EMMC=<unpacked update.img>` (run.sh, run-klippy.sh) gives the VM the
printer's whole eMMC instead of the rootfs image and the data disk, and
puts `u1boot.py` where the printer has its loader and U-Boot:

```
emmc.img  GPT, the sectors of Snapmaker's parameter.txt (read back from a U1)
  uboot_a uboot_b   4 MiB each   uboot.img (kept, not run)
  misc              4 MiB        the A/B data, 2048 bytes in
  boot_a boot_b     32 MiB each  boot.img: a FIT, SHA-256 per image, unsigned
  system_a system_b 300 MiB each rootfs.img: squashfs (zstd)
  oem               1 GiB        ext4: the overlay's upper layer, the sim's files
  userdata          the rest     ext4 (29 GiB on the printer, 2.3 GiB here)
```

### Any .bin to start from

`U1S_BIN` picks the firmware the VM starts with: any U1 `.bin`, whoever
made it, on the eMMC and on the five boards. So an upgrade can be tested
from what a printer really has on it:

```
./firmware.sh add ~/U1_2.2.0.262_upgrade.bin stock-2.2.0     # once per file
./firmware.sh list
RESET=1 U1S_BIN=stock-2.2.0 ./run-klippy.sh                  # that firmware, freshly installed
./update-test.sh ~/kiln-u1.bin                               # the upgrade, by the printer's own updater
```

`RESET=1` makes the eMMC anew; without it the VM goes on from its last
state, and a different `U1S_BIN` is refused. The unpacked files are in
/data/dev/u1-firmware (`U1S_FW`), out of the repo. `U1S_EMMC=<directory>`
still names an unpacked one directly.

An updater flashes the boards too. It writes their stand-in's flash
(below); before the next boot `run-klippy.sh --between-boots` starts the boards
klippy talks to on what was written, so klippy meets the firmware the update
left, matching or not.

Snapmaker's updater also has the overlay cleared at the next start. The
sim's own files are in it, so that is done from outside, between the two
boots: what was in the overlay is gone for the new system, as on the printer
(it stays in /oem/sim/cleared-N-upper and -work to look at), and the sim's files are back.

`update-test.sh` drives the updater of the firmware that is running:
Snapmaker's (`systemUpgrade.sh`, which firmware built on Snapmaker's has
too), or Kiln OS's `u1-update`.

One QEMU run per boot of the printer. Before each, `u1boot.py` does what
Rockchip's U-Boot does with the A/B data (Android's AvbABData:
rk_ab_ops_user.c, android_ab.c): no valid data makes new (a priority 15,
b 14, 7 tries each); the slot with the higher priority that is successful
or has tries left starts (with none, last_boot's); a slot not yet
successful loses a try. Then the slot's boot FIT has to check, and the VM
starts on the slot's system partition (`root=PARTUUID=`,
`android_slotsufix=`). Snapmaker's S99_bootcontrol commits the slot at
every boot (`updateEngine --misc=now`): successful, no tries, last_boot.
A reboot in the guest or a killed QEMU (a power cycle) is the next boot;
a shutdown ends the run. `u1boot.py show|set emmc.img` reads and writes
the A/B data (set: what an update does to the slot it wrote).

The kernel: the stock system partitions are zstd squashfs, which the default
virt kernel can't read. `build-kernel.sh` builds one from the same source
(Rockchip develop-6.1) and its config, plus zstd squashfs, a PCI host
and SDHCI on PCI; `U1S_KERNEL=<Image>` uses it.

Tested (ai-apps2, stock 2.2.0): a blank misc boots slot a and the guest
commits it; a guest reboot comes back on the same slot; with slot b set
as an update leaves it (priority 15, 7 tries), b boots and commits, and
misc then holds byte for byte what the real U1's does (a 14/0/1, b 15/0/1,
last_boot 1); a boot_b that doesn't check, or a slot b that never commits,
is tried 7 times and slot a starts again; klippy in the VM reaches
"Printer is ready" from the eMMC.

Not modelled: the loader's and U-Boot's own slots, whether Snapmaker's SPL
takes a try of its own, what U-Boot does after a FIT that doesn't check
(a reset here), a watchdog for a boot that hangs (pull the plug: kill
QEMU). The eMMC is an MMC disk (mmcblk0) on a PCI SDHCI controller, so
it needs build-kernel.sh's kernel.

## USB: a stick, and the boards (mcu/usbboards.py)

`U1S_USB=stick.img` puts a USB stick with that image into the printer.

`U1S_BOARDS=<dir>` puts the five MCU boards on the VM's USB, the four heads on
ports 1-4 of a hub as in the printer. They are USB devices to the guest
(QEMU's usb-redir; it needs `libusbredirparser`), so its own kernel, sysfs,
cdc_acm and dfu-util work on them: nothing in the guest is replaced, unlike
`mcu/u1mcu.py`. A board runs its flash file, or its chip's ROM loader (ST's DFU
protocol) when it gets power with its boot line down. Klipper keeps its virtio
serial lines: these boards only answer who they are, and take a flash.

```
python3 mcu/usbboards.py $U1S_DIR/boards 7791 --main main.bin --head head.bin
```

The supplies and boot lines are GPIOs the virt board doesn't have. In the
guest: `mcu/simgpio.c`, a module with 128 lines under the RK3562's numbers, and
`mcu/pins.sh http://10.0.2.2:7791`, which tells the host about them. Build the
module against the guest's kernel. The model also takes `POST /power off|on` (the
printer's switch), `POST /slow MS` (per flash page, to cut the power in the
middle of one) and `GET /state`.

Run with Kiln OS (`u1-mcu`): all five flashed from another firmware, nothing to
do at the next start, the power cut while a head is written (repaired at the
next start), a head unplugged, `flash all`. The real chips' loaders may differ
in detail; that needs the printer.

The screen: `screen.py` sends touches as pixels, as the U1's panel does for
Snapmaker's gui. Kiln OS's HelixScreen goes by the device's range: `--scale`.

## Installing a .bin (update-test.sh)

`update-test.sh <file.bin>` installs a U1 firmware file in the running VM
(run.sh with U1S_EMMC and U1S_KERNEL) with Snapmaker's own updater:
`systemUpgrade.sh upgrade all`, with the stock upfileUnpack and
updateEngine. They unpack the file, flash the MCUs, write the other slot,
set the A/B data and reboot; u1boot.py starts what they left.

The MCUs are a stand-in (`mcu/u1mcu.py` as lava_io, lsusb and dfu-util,
from /oem/sim/bin, first in the updater's PATH): a flash file per board,
DFU when a board gets power with its BOOT line low, and the product string
of the image it holds. An image that can't start or has another version
fails the updater's check as on the printer. The heads' BOOT lines go by
hub port: head0 is HEAD_MCU2_BOOT.

What Snapmaker's updater does (2.2.0), as seen here:

- No check of the version: older, newer and made-up versions all install.
- `upfileUnpack -c`, the first check, passes a file with damaged contents;
  the unpack after it finds the MD5 and stops (exit 2).
- The MCUs go first. Each one's version must equal MCU_DESC, else three
  tries, the MCUs flashed so far go back to the old firmware, and the
  update ends (exit 3) before the SoC is touched. A head whose image has
  the all-zero version of a plain Klipper build is not put back.
- /oem/.debug goes at the start, even if the update then fails: the next
  boot clears the overlay.
- Success ends in a reboot: exit 143 is the updater killed by it.

Tested with files from u1bin.py (workspace repo, U1_Kiln_Port): another
rootfs goes to slot b, byte for byte, boots and commits; the stock .bin
from there goes back to slot a; a file whose boot.img doesn't check
installs, is tried 7 times, and slot a starts again; a damaged file and a
wrong head firmware leave both slots as they were.

Kiln OS as a .bin (u1bin.py build with Kiln's boot.img and rootfs.img, the
rest Snapmaker's 2.2.0): Snapmaker's updater flashes the MCUs, writes slot b
and reboots; Kiln starts on the kernel written there, confirms the slot, has
the stock system's settings and G-code files, "Printer is ready", G28.
`u1-slot other` and a reboot start Snapmaker's system again, which commits.
A trial with Klipper and Moonraker held down isn't confirmed: after 300 s
Kiln reboots into Snapmaker's slot by itself.

Kiln's boot picker and its updater (kiln-os, snapmakeru1-system: u1-os,
u1-update) start and update two more systems, files on the data partition,
inside Kiln's slot. Tested here, Snapmaker's slot untouched each time:

- an update with the same kernel, and one with another kernel
- a damaged image on trial: the system before it starts
- the power cut while the kernel is written: Kiln starts again. The two
  test kernels differ in their header only, so the half-written one could
  still boot
- a kernel that fails its check: 3 tries, then Snapmaker's slot
- a data partition `e2fsck -p` can't repair: the recovery starts and
  repairs it, the next start is the usual system
- Klipper and Moonraker held down on trial: the system before it starts

Not covered: starting it from the touchscreen (Local Update), real DFU,
and the start-up MCU check of a new slot (skipped with Snapmaker's
/oem/.skip_checking_mcu: the VM has no boards on USB). So the MCUs after
a fallback to the old slot, which hold the new firmware, aren't tested.
With run.sh alone (no run-klippy.sh) the overlay with the sim's own files
is gone after an update: remake the disk (RESET=1) before using the screen
again.

## Credits

The default virt kernel (`run.sh`) and the kernel config `build-kernel.sh`
starts from are the PAXX project's open base-kernel; its virt board boot
line was the model for run.sh's.
