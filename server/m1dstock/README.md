# The Sovol M1D's own system, in a VM

`server/native/m1drun.sh` runs the emulated M1D's boards, klippy and
Moonraker in a mount namespace of this machine. This directory adds the rest
of the printer: its whole Debian 11, booted in a VM, for what needs a kernel
of its own. USB, udev, systemd, Wi-Fi and Bluetooth work there as on the
printer, so an add-on that installs a driver, a udev rule or a service can be
tried out.

```
KERNEL_CONFIG=config server/native/m1dsetup.sh BACKUP.tar.gz    # once
server/native/m1drun.sh start
server/native/m1drun.sh system          # up after about two minutes
ssh -p 7122 sovol@127.0.0.1             # the password in the backup
server/native/m1drun.sh system stop
```

`config` is the printer's kernel configuration, `ssh sovol@PRINTER zcat
/proc/config.gz`.

```
 this machine                              the VM (QEMU virt, arm64)
 boards, klippy, Moonraker  <-- 7125 --    Sovol's Debian 11, kernel 4.9.170
   (in step with the clock)  -- /home -->  /home/sovol (9p, the same files)
 m1dsystem.py  <-- start, stop, restart -- klipper.service, moonraker.service
 m1dpanel.py   <-- /dev/fb0, touches ----  sovol_app, sovol_ui
 m1dradio.py   ==  ttyS1 (H4) ===========  hciattach, bluetoothd
```

- **Kernel** (`build-kernel.sh`): the printer's version from kernel.org, with
  the printer's configuration and QEMU's devices. The USB, network and
  Bluetooth drivers are the ones an add-on meets on the printer. Allwinner's
  own drivers aren't there.
- **Disk** (`make-disk.sh`): the printer's root file system from the backup.
  It keeps what is changed on it. The printer's own Wi-Fi networks and their
  passwords are left out. What the VM needs besides is added at each boot, in
  `/run` (`kiln-init`, `guest/`).
- **klippy and Moonraker** stay on this machine. The VM's `klipper` and
  `moonraker` units start and stop them there, so `systemctl restart klipper`
  does what it does on the printer. Moonraker finds the VM's systemd on its
  D-Bus, and klippy's plug-ins find BlueZ there, if the VM runs when they
  start.
- **Priority**: the VM runs at `nice 19`. The touchscreen's software GPU
  would take every core from the boards.

## What can be plugged in

`GET /system` on port 7189 shows it. `POST /system` changes it, and it is
kept over a restart:

| | |
|---|---|
| `{"ethernet": true}` | A USB Ethernet adapter, RTL8153B (0bda:8153). Sovol's kernel doesn't know this version of the chip (`Unknown version 0x6010`), as on the printer; its second USB configuration is CDC Ethernet. |
| `{"cable": false}` | The adapter's network cable. |
| `{"stick": "NAME"}`, `null` | A USB stick (FAT32) with the files of `<run dir>/sticks/NAME`. Files written to it are there after it is pulled out. |
| `{"webcam": false}` | The chamber camera (0c45:6360), a sketch of the bed and the heads. Mainsail in the VM shows it: port 7180. |
| `{"nozzlecam": false}` | The nozzle camera (05a3:9230), the picture `nozzlecam.py` makes. |
| `{"xcam1": false}`, `{"xcam2": false}` | The Bluetooth cameras on the toolheads. They see the calibration strip from where the head is. |
| `{"scale": 1011}`, `null` | A Bluetooth scale nearby (Renpho ES-SNG01), with 1011 g on it. |

- **Wi-Fi**: `wlan0` is a `mac80211_hwsim` radio. The access point is the
  second one, in a network namespace of the VM: SSID `Kiln`, password
  `kilnkiln`. The touchscreen's Wi-Fi page finds and joins it.
- **The network** behind Wi-Fi and Ethernet is `192.168.7.0/24` with a DHCP
  server and nothing else. `INTERNET=1 server/native/m1drun.sh system`
  connects it to the internet. Sovol's `sovol_app` and `sovol_ui` don't run
  then: they would register the printer at Sovol's servers.
- **Bluetooth** (`m1dradio.py`): Bumble's software controller on the UART,
  with a real M1D's version numbers. The two cameras speak the protocol of
  Sovol's `soc_ble_host_service`. They have the addresses in the backup's
  `ble_pair.txt`. Sovol's `ble_pair_tool` pairs them too.

## Flashing the boards

The bridge board is on the VM's USB as on the printer's: `can0`, brought up by
the printer's own network configuration. `candump can0` shows klippy's
traffic. With klipper stopped (`sudo systemctl stop klipper`) the boards stay
on, and Klipper's flash tool works:

```
cd ~/klipper/lib/canboot
python3 flash_can.py -i can0 -q                          # who is there
python3 flash_can.py -i can0 -u UUID -f klipper.bin      # one of the six
```

The bridge itself (`[mcu]`) is flashed over USB. The first command puts it in
its boot loader and then finds no board, as `can0` is gone:

```
python3 flash_can.py -i can0 -u UUID -f klipper.bin
sudo ~/klippy-env/bin/python flash_can.py -d /dev/serial/by-id/usb-CanBoot* -f klipper.bin
```

`systemctl stop` and `start` of klipper power the boards off and on, unlike on
the printer. After a flash that was cut off, flash again before that: this
loader starts any firmware whose first word is there, and a board with half
of one hangs. It takes deleting its `<run dir>/flash/BOARD.bin` then (the
debug probe of a real one), and starting klipper. A board whose cable is out (the page's Peripherals card) isn't
found.

## Tested (2026-12-26)

- The adapter: the kernel's error, then an installer that switches it to CDC
  Ethernet (udev rule, service, `.link` file), DHCP, the cable and the
  adapter out and in, a reboot.
- A stick: mounted by Sovol's udev rule, its `autorun.sh` run, a print started
  from it on the touchscreen and finished after the stick was pulled out.
- The touchscreen: first setup, Wi-Fi, files, a print.
- `_AUTO_CALC_X_ROT`, all of it: 39.0001 and 39.0031 mm for a true 39.
- The scale with LaneTag's Bluetooth scale support: found, weighed, tared,
  lost and found again.
- Flashing: a toolhead (F103) and the motion board (F407) over CAN, the
  bridge over USB; a flash cut off in the middle and done
  again; the same with the power off in between: a dead board.
- `systemctl restart`, `stop` and `start` of klipper and moonraker in the VM.

Not modeled: the SoC (its GPU, video encoder, eMMC and boot loader), and
Bluetooth other than Low Energy.
