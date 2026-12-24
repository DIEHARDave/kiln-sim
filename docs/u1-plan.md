# Snapmaker U1 in the simulator: plan

Status: plan, 2026-12-23. Nothing built in the sim yet. The firmware for
both boards builds from source (step 1 below).

## What the U1 is

The facts below come from the user's U1 (10.0.1.173, PAXX v2.1.2-paxx12)
and from Snapmaker's published source.

| Part | Real U1 | Source |
|---|---|---|
| Host | Rockchip RK3562, aarch64, Linux 6.1, Buildroot | `/proc/device-tree/model` |
| Klipper host | Snapmaker fork "lava" 2.1.0.157 (Python 3.11) | [Snapmaker/u1-klipper](https://github.com/Snapmaker/u1-klipper) |
| Moonraker | Snapmaker fork | [Snapmaker/u1-moonraker](https://github.com/Snapmaker/u1-moonraker) |
| Main MCU | AT32F403A, Cortex-M4F at 240 MHz, 256 KB flash, 96 KB RAM, no boot loader (app at 0x08000000) | `lava/at32f403a_config` |
| Main MCU link | USART5 PB8/PB9 at 921600 baud, `/dev/ttyS6` | `[mcu]` |
| Toolhead MCUs (4) | AT32F415, Cortex-M4 at 144 MHz, 32 KB RAM, USB CDC (OTG FS, PA11/PA12) | `lava/at32f415_config` |
| Shipped MCU images | `/home/lava/firmware_MCU/{at32f403a,at32f415,gd32h757}.bin` (gd32h757 = `ext_mcu`, the factory calibration fixture in `factory1.cfg`, not fitted) | printer |

Klipper reports the main MCU as `stm32f103xe` and the toolheads as
`stm32f105xc`. Snapmaker builds both chips as variants of Klipper's stm32
port (`CONFIG_MACH_AT32F403A`, `CONFIG_MACH_AT32F415`).

### Main board (from `lava/printer.cfg`)

- CoreXY X/Y: TMC2240 on hardware SPI (spi2 CS PB12, spi4 CS PE12).
  Homing is sensorless (DIAG PC10 / PC14), and source v2.2.0 adds phase
  stepping.
- Z: TMC2209 on a bit-banged UART (PB4), sensorless (diag PC15).
- Bed heater: PE9, thermistor PC2. Chamber thermistor: PC0. Current
  sense: PC1 (ADC).
- Fans with tachometers (PC8/PC7, PA8, PA9/PA6), purifier power
  (PE15/PA7), LED PA10, power-loss input PB7.
- Toolhead dock sensors (`park_detector` pins: PB0 and others).

### Toolhead board (each of e0-e3)

- Extruder: TMC2209 (UART PA15), step PA8 / dir PA9.
- Heater PB5, thermistor PA2, heater switch PB7.
- Fans with tachometers (PB3/PB4, PB0/PA10).
- Filament motion sensor PA1.
- Inductance coil probe on PA0, through Snapmaker's own
  `src/stm32/inductance_coil.c`, which uses a timer capture.
- Accelerometer on spi1 (CS PA4): LIS2DW or SC7A20. LDC1612 is also built
  in.
- Park pins: active PB1, grab-valid PA3.

### Host-side parts with no MCU

- RFID: `fm175xx_reader`, two FM175xx chips on the host's spidev2.0/2.1.
- `mqtt`, `timelapse`.
- `machine_state_manager`, `print_task_config`, `filament_detect`,
  `flow_calibrator`.
- `stepper_calibrate` is a compiled `.so` (aarch64, CPython 3.11): there
  is no source, so the sim needs a stub.

## Stock or PAXX: a toggle

The page gets a Firmware row: **Stock** (Snapmaker) or **PAXX extended**.
The MCU firmware is the same on both. The host side differs:

| | Stock | PAXX extended |
|---|---|---|
| klippy | u1-klipper at the release tag | the same, plus PAXX `11-patch-klipper` patches 01-08 |
| Moonraker | u1-moonraker | the same, plus `12-patch-moonraker` and SpoolLink |
| Config | `lava/printer.cfg` + Snapmaker's | the same, plus `firmware-config` (extended2.cfg, tweaks: AFC-Lite, spoollink, RFID choice, faulty-toolhead bypass) |
| RFID | fm175xx (stock reader) | OpenRFID, or lanetag-klipper (`rfid: lanetag-klipper`) |
| Screen | Snapmaker's `gui` (closed, aarch64) | HelixScreen (PAXX app) |

For versions, u1-klipper tags releases (1.3.0 ... 2.1.0, 2.2.0). The
user's printer is 2.1.0.157. PAXX pins its base in its build scripts
(to check).

## Steps

1. **Firmware from source.** DONE 2026-12-23 in ai-apps
   `~/workspace/u1-fw/`:
   - `at32f403a-src.bin` (65,672 B) and `at32f415-src.bin` (45,912 B),
     both u1-klipper ec74215d (2.2.0) with Snapmaker's configs.
   - The shipped images are smaller (47,804 / 46,376 B), probably a
     different toolchain or optimization level.
   - 2.1.0 (7ac453b5, the printer's version) built too: `2.1.0-at32f403a.bin`
     (47,580 B, near the shipped 47,804) and `2.1.0-at32f415-serial.bin`.
     2.1.0 has the plain interrupt serial driver; 2.2.0 adds a DMA one.
   - The sim's toolhead build: Snapmaker's own `at32f415_config` (USB CDC),
     `2.1.0-at32f415-usb.config` / public/fw/u1-head.bin (46,672 B; the
     shipped image is 46,376). The earlier USART3 build (`CONFIG_SERIAL=y`,
     PB10/PB11 at 921600) is kept as public/fw/u1-head-serial.bin and runs on
     the same machine.
   - Both builds need `CONFIG_WANT_SC7A20=y` on the make line: Snapmaker's
     configs set it, but 2.1.0's Kconfig has no such symbol, so the config
     sync drops it and the toolheads miss `query_sc7a20`:
     `make OUT=out-x/ KCONFIG_CONFIG=<config> CONFIG_WANT_SC7A20=y`.
2. **QEMU machines** in the sim's QEMU (`qemu/hw/arm/kiln_u1.c`), after
   `kiln_flsun.c` (also an F1-style chip). STARTED 2026-12-23 on ai-apps2
   (branch feat/u1): both machines boot the 2.1.0 firmware and answer
   Klipper's identify over the serial chardev. Modeled so far: flash
   (1 MiB main / 128 KiB head, erased; Snapmaker's power-loss record sits
   in the last two sectors), SRAM, system memory, CRM ready bits, DWT,
   GPIO, the host link USART, the watchdog, and a bxCAN stub (the main
   board brings up CAN2 on PB5/PB6; nothing on the bus), ADC1/ADC2, and SPI
   with the X/Y TMC2240 register files. With these, Snapmaker's klippy
   (native, on ai-apps2) reaches ready on the full `lava/printer.cfg`.
   Pacing: `-icount shift=3,align=off,sleep=on`, `KILN_VCLOCK`,
   `KILN_IDLE_WFI=1` (without it: "Rescheduled timer in the past"; with
   shift 0-2 five boards on one host now and then fall behind: "Timer too
   close"; shift 3 still does it about one start in ten).
   Modeled since (2026-12-23), and checked with Snapmaker's klippy:
   - TMC2209 single-wire UART (Z, the head extruders), TMC2240 MSCNT;
   - the bed (PE9, PC2) and the cavity sensor (PC0), the hotends (PB5,
     PA2): M140/M104 heat, verify_heater is happy;
   - the extruders and the head filament switch (PA1, a presence switch
     read as an analog button);
   - the power rails: `py/u1/host/bin/lava_io` and the relay's control
     socket (klippy power-cycles all five MCUs every time it starts).
   - **Power rails in the browser:** DONE 2026-12-23. klippy's
     `lava_io set MAIN_MCU_POWER=0/1` and `HEAD_MCU_POWER=0/1` (os.system,
     replaced in py/u1/pyodide/kiln_bundle.py) reach u1world.js `lavaIo`,
     which sends each board a supply record (IN_RESET, unit 1). A board
     whose supply is off resets and sits in an idle loop in system memory
     (the cpsie/wfi/cpsid idiom, so lockstep still parks it) until the
     supply comes back, then boots again. So klippy start power-cycles all
     five boards and the heads re-enumerate over USB; a heater fault
     (verify_heater/error_mcu: `set_extruder_power('off')`) drops all four
     heads and klippy shuts down with "All extruder MCUs lost", as a real
     U1 does; FIRMWARE_RESTART powers them back up. The HEAD_MCUn_BOOT
     lines are accepted but not modeled, on purpose: klippy always sets
     BOOT=1. Only Snapmaker's head update (systemUpgrade.sh) sets BOOT=0
     and power-cycles a head into the AT32 ROM's USB DFU (2e3c:df11) for
     dfu-util; modeling that needs a DFU ROM stand-in and a host side to
     run dfu-util, and nothing in the sim drives it yet.
   Still to do: fan tachometers, the accelerometers, the heads' clock
   jitter.
   - **Toolhead link:** USB, DONE 2026-12-23 (serial came first,
     2026-12-22). kiln_u1.c models the AT32F415's OTG FS core (DWC2,
     device mode, 0x50000000, IRQ 67) as Klipper's usbotg.c drives it, and
     the SoC's host on the cable: it resets the port when the pull-up comes
     on, enumerates as Linux does (descriptors, address, strings,
     configuration; cdc_acm's line state and coding), then moves the host
     link over the bulk endpoints. The heads keep printer.cfg's by-path
     names (src/emu/u1world.js U1_HEAD_PATHS); the page boots each head
     with `-name e<n>` (native: KILN_U1_UNIT) for its hub port and chip
     ID. A USART build still works: the link goes to the USART until a head
     is configured over USB.
3. **klippy in Pyodide.** What Snapmaker's klippy needs on the host
   (found running it natively): an MQTT broker (`[mqtt]`, localhost:1883),
   `lava_io` (it switches the MCUs' power and boot pins), the Python
   modules paho-mqtt, cryptography, numpy, and `spidev`/`gpiod` for the
   head RFID readers (stand-ins in `py/u1/host/`).
   - u1-klipper's klippy, with its chelper built as the sim does for
     Kiln;
   - stubs for `stepper_calibrate` (.so) and `mqtt` (no broker);
   - `fm175xx_reader` runs as on the printer, its polling thread a
     reactor greenlet (kiln_shims): `py/u1/host/spidev.py` models the two
     FM175xx chips on SPI bus 2 and the tags in their coils (gpiochip1
     lines 27/24 pick the upper or lower coils);
   - Python 3.11 code on Pyodide 3.14: check what breaks;
   - lockstep with five boards, as the C5 runs three.
4. **The machine's world:** DONE 2026-12-23, natively (QEMU +
   `server/u1/relay.py`); the browser's world does the same later.
   - CoreXY motion; sensorless homing (each motor slips at the frame and
     raises its driver's DIAG); G28 with precise corexy homing;
   - four docks with park detectors: T0-T3 pick and park;
   - the inductance coil Z probe on whichever head is picked;
   - the feeders: motors through the swing gear, tachometers, counting
     wheels, port sensors. Each lane's filament has a tip and, once the
     spool runs out, a tail along the path (head switch at 1000 mm, gears
     1002, nozzle 1060). Snapmaker's preload, `FEED_AUTO LOAD=1`, `UNLOAD=1`
     and a runout pause mid-print all work. The relay's control socket
     takes `filament LANE out|in|loaded|end`.
   - the build plate and the XYZ offset calibration hole (2026-12-24):
     the coil reads the distance to the nearest metal (kiln_u1.c
     `bed_gap`). With the plate on that is its top; the Peripherals card's
     Build plate row takes it off, and the coil then reads the bare bed
     1 mm lower and a round hole in it at (13, 234.5), 7.5 mm across the
     radius and 2 mm deep (guesses that fit Snapmaker's macros, not
     measured). `_DETECT_PLATE`'s check (the hole over 1.1 mm under the bed
     next to it) and `XYZ_OFFSET_CALIBRATE` (the floor, then the wall in
     +-Y, a circle fit) both work: T0's center comes out at 12.81, 234.51
     (x is off by the world's homing give, the same for every tool).
     Snapmaker's G28 prints a probe result of about 104.5 (or wherever the
     bed was): it sets Z to 1.1 x its travel and probes down, then sets Z
     from the probe, so that number is only where the bed started;
5. **Moonraker and the screen:**
   - u1-moonraker in server/ (its own compose services);
   - PAXX: the HelixScreen homeserver with the snapmaker-u1 target;
   - Stock: DONE 2026-12-24. Snapmaker's `gui` (stock 2.2.0) runs on
     Snapmaker's own root file system on a QEMU virt board (server/u1stock/,
     PAXX's kernel and boot line). Its Moonraker socket is a bridge to the
     sim's Moonraker, so it drives the emulated U1: the first-boot wizard's
     device calibration homes, probes and changes tools on it. The Stock
     pill shows it (screen.py: QMP screendump and multitouch, as pixels).
6. **3D view** from the user's U1 photos (as the T1 and V400 were).
7. **Peripherals:**
   - the feeders and RFID: DONE 2026-12-23. The Peripherals card has a row
     per lane (T0-T3): the spool loaded to the head, at the port (the
     feeder takes it) or none, Run out, and the tag on the spool. Tags:
     OpenSpool NTAG215 (PAXX's 13-patch-rfid reads them; stock 2.1.0
     can't), a MIFARE Classic with factory keys (both fail auth with
     Snapmaker's derived keys, as on the printer), or a dump file of a real
     tag (1024 bytes MIFARE Classic 1K, 540 NTAG215). Snapmaker's own tags
     are RSA-signed: only a dump of a genuine one passes on stock. The
     model's spools follow the lanes and take their tag's color;
   - lanetag-klipper on PAXX: DONE 2026-12-24. The Peripherals card's
     Filament Detection row picks Snapmaker's reader or LaneTag for
     Klipper, as PAXX's `[components] rfid` does (the page reloads).
     `stage_u1_paxx.sh` puts lanetag-klipper (`LANETAG=`, default
     ~/workspace/lanetag-klipper) in /oem/printer_data/lanetag-klipper,
     its snapmaker_u1 entry point the simulator's (`py/kiln_lanetag.py`;
     klippy's extras/ link to it comes at the first load, as install.sh
     makes it). The card writes `[fm175xx_reader] enabled: False` and
     `[lanetag_klipper]` to kiln-sim-peripherals.cfg, which
     `extended/klipper/zz_kiln_sim.cfg` includes. LaneTag's
     SnapmakerU1Readers drive the same chip model; it reads the four
     OpenSpool heads at boot and on a lane swap, and hands each spool to
     `filament_detect`. The chip model checks and adds CRC_A as the
     TxMode/RxMode bits ask (LaneTag computes CRC itself, Snapmaker's
     driver lets the chip do it);
     Snapmaker's own tags: the lane tag picker has four made in their
     layout (MIFARE Classic 1K, keys from the UID by HKDF; PLA Basic, PETG
     Basic, PLA Silk two-color, TPU 95A). LaneTag reads them all (it skips
     the RSA signature); Snapmaker's reader, PAXX's or stock's, rejects
     them at the signature (SIGN_CHECK_ERR), as a real U1 would an
     unsigned tag. A card now falls back to IDLE after a wrong key, so a
     reader that tries several vendors' keys (LaneTag) can select it again;
   - the camera: DONE 2026-12-24, on PAXX. The case camera is PAXX's
     `[webcam case]` behind /webcam/ (server/camera.py, the page's frames:
     the 3D view from the camera's place, 960x540, brightened as the
     camera exposes for the dark chamber). PAXX streams it over WebRTC
     (camera-streamer); here it is PAXX's MJPEG choice: /webcam/stream,
     /webcam/snapshot.jpg, 16:9. The Peripherals card's Case camera row
     turns it on or off (Moonraker's entry enabled or disabled) and shows
     the stream. Its place (under the roof, front left, over the gantry)
     is a guess. Stock 2.2.0 serves its camera through Snapmaker's unisrv
     (MQTT `camera/request`), not modeled.

## Help from PAXX

PAXX's `41-feature-toolhead-mcu-simulator` builds `dummy_at32f403a`, a
Linux-process Klipper MCU from u1-klipper with the toolhead's pin and bus
names. GPIO, ADC and I2C answers come from `pins.conf`, and it runs on a
pty. It is a quick way to get klippy up with four toolheads before the
QEMU head model exists, and a reference for which commands each toolhead
section needs (`inductance_coil`, `power_loss_check`).
