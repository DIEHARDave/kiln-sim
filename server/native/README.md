# Boards on the server

The emulated Snapmaker U1, with its five boards and klippy running natively
on the server instead of in the tab. Pick it in the U1 page's Simulator
Settings (**Boards: On the server**, `?boards=server`). The tab then runs no
boards and no klippy. It follows the stack's Moonraker, as it follows the
stock host's (`src/emu/stockprinter.ts`).

It is the same software as the page's:

- the same QEMU machines and firmware images (`public/fw/`: Kiln OS's
  `u1-kiln-main.bin` and `u1-kiln-head.bin`, stock's `u1-main.bin` and
  `u1-head.bin`);
- the same klippy bundle (`public/klippy/u1-kiln.zip`, `u1.zip`);
- the same lockstep glue (`py/kiln_lockstep.py`) and chelper changes
  (`py/build_chelper.sh`), built with gcc by
  `py/native/build_chelper_native.sh`.

Only the host changes. CPython replaces Pyodide, and `py/native/kiln_native.py`
replaces `src/emu/klippyhost.js`: the boards run to klippy's next wake in
2 ms steps, and each board parks in turn.

```
QEMU kiln-u1-main ─┐  KILN_BRIDGE=<run>/main.kb (the lockstep page in a file,
QEMU kiln-u1-head ×4┤   qemu/hw/arm/kiln_common.c; futex waits across processes)
                   ├─ kiln_native.py: klippy in lockstep, -a klippy.sock, -I printer
                   └─ relay.py (kiln chardevs): docks, gap, filament switches, extrusion
klippy.sock ── moonbridge.py ── ws://127.0.0.1:7127/kiln-bridge/ ── bridge.py ── Moonraker
```

The Peripherals card and the power button reach the server's boards
through `/u1-native/` (`kiln_native.py --control-port`: `U1Controls`, the
part of the page's `u1world.js` the card changes):

- lanes, top cover and build plate become the main board's inputs;
- tags go to the reader chips' model (`js.kilnU1Rfid`);
- the plug cuts every board's supply and stops klippy, and klippy starts
  afresh when power comes back;
- klippy's `lava_io set` switches the supplies, as in the page.

The card shows the filament at the switches and the top cover's fans
(`GET /u1-native/state`). The page sends its card's whole state on
connect, and again when it finds a server that started since. The server
keeps the last state in `<run dir>/peripherals.json`. A restart applies it
before the boards first run, so the printer boots with its spools and tags
where the card left them, as in the page.

`moonbridge.py` holds `bridge.py`'s one tab place, so Moonraker needs no
change. A tab that runs its own klippy takes the place over. moonbridge then
steps aside and exits, so the two never fight over it. Start it again to
take the place back.

## Speed (ai-apps2, 2026-12-24)

| | tab (wasm) | server (native) |
|---|---|---|
| idle | about 1x | 3-4x |
| G28 | 88-90 s | 23 s |
| XY moves at 300 mm/s | about 0.5x | about 1.0x (main board 90% of a core) |

It runs at wall time by default (`PACE=1.0`), as a real printer does.
`PACE=` (empty) runs it as fast as it goes.

## Setting it up (ai-apps)

```
cd ~/src/kiln-sim-dev
bash qemu/setup.sh ~/workspace/qemu-kiln && ninja -C ~/workspace/qemu-kiln/build qemu-system-arm
server/native/setup.sh            # venv + root-u1-kiln, root-u1 in /data/dev/kiln/u1native
cp server/native/kiln-sim-u1native.service ~/.config/systemd/user/
systemctl --user daemon-reload && systemctl --user start kiln-sim-u1native
```

On the tests' stack (bridge :7227, Moonraker :7225):

```
BRIDGE=ws://127.0.0.1:7227/kiln-bridge/ MOONRAKER=http://127.0.0.1:7225 CONTROL_PORT=7283 \
    server/native/u1run.sh /tmp/kiln-u1native-test
server/native/u1stop.sh /tmp/kiln-u1native-test
```

`ROOT=/data/dev/kiln/u1native/root-u1` runs Snapmaker's stock bundle and
board firmware instead of Kiln OS's. The page shows whichever one the server runs.

## Known

- In this mode the 3D view follows the head, but it doesn't draw the
  printed path.
- A board parked in lockstep ignores SIGTERM. `u1stop.sh` kills the boards
  with SIGKILL.
- In the bundle, `/home/lava` is moved into the root (`setup.sh`). The page
  has it at `/` in Pyodide's file system.

## The Sovol M1D

Sovol's M1D (two heads on one gantry, the right one changing between six
docked nozzles, and a six-lane feeder) runs only here, not in the tab:

```
server/native/m1dsetup.sh BACKUP.tar.gz     # once; the printer's root file system
server/native/m1drun.sh                     # Mainsail on :7187, Moonraker on :7125
server/native/m1drun.sh stop
```

The page shows it at `/?engine=emulated&printer=m1d` (the picker's Sovol
M1D): both heads where the boards' steps put them, the docks, the lanes and
the lines each nozzle lays. It follows the control port's trail of the motors
(`GET /path?since=N`) and Sovol's Moonraker, through the page's server
(`/m1d-native/` and `/m1d-moonraker/` in `vite.config.ts`; `KS_M1D_NATIVE`
and `KS_M1D_MOONRAKER` for other ports). Its Peripherals card puts filament
and nozzles in and takes them out.

- **Boards** (`qemu/hw/arm/kiln_m1d.c`): two STM32F407 and five STM32F103
  with Sovol's Klipper firmware, on an emulated CAN bus. The first F407 is
  the USB-CAN adapter, as on the printer. `m1dsetup.sh` builds the firmware
  from the Klipper source on the printer.
- **Host**: Sovol's own klippy, Moonraker, Mainsail and nginx site, with the
  printer's unchanged configuration, in a mount namespace with its paths.
  None of Sovol's files are in this repo.
- **World** (`py/native/kiln_m1d.py`): the gantry's four Z motors, the bed
  probe's coil, the docks and the nozzle lock, and the filament in each
  lane. `GET /state` on the control port (7184) shows it.
  `POST /peripherals` puts filament in or pulls it out
  (`{"lane": 1, "in": false}`; lane 0 is the left head's spool) and takes a
  nozzle out of its dock (`{"dock": 1, "in": false}`). It is kept over a
  restart in `<run dir>/world.json`.
- **Optional boards**: the chamber heater (`chamber_hot.cfg`) isn't fitted at
  first, the feeder is. `POST /peripherals` with
  `{"board": "chamber", "in": true}` (or `"feed"`) puts its cable in or pulls
  it out; klippy looks for them when it starts, so follow it with
  `FIRMWARE_RESTART`. The heater warms the chamber's air, and with it the bed
  and the hotends: 25 to 45 C in about six minutes. Those figures are a
  guess, not measured.
- **Card reader** (`usbreader.py`): a PN532 on a USB-serial adapter
  (`/dev/ttyUSB0`) or a LaneTag Bridge with its scale (`/dev/ttyACM0`), the
  page's chip model on a real tty with a USB port's sysfs entries. None is
  plugged in at first. On port 7185, `POST /reader` takes
  `{"reader": "bridge"}` (`"pn532"`, `"none"`),
  `{"tag": {"text": "SPOOL:12"}}` (an `"openspool"` object, a dump as
  `"memory"` in hex, `{}` for a blank tag, `null` to take it off) and
  `{"weight": 850}`. `GET /reader` shows them, and a tag the printer wrote.
- **Nozzle calibration** (`_TOOL_LOCATE`): the camera that looks up at a
  nozzle (`nozzlecam.py`, USB 05a3:9230) and the switch a nozzle presses
  (main board, `PE9`). The picture is the photo the printer took of that
  nozzle, from the backup (`<run dir>/photos/printer`), moved to where the
  emulated nozzle is. Sovol's own scripts and neural net find it there.
  `POST /peripherals` moves a nozzle in its holder
  (`{"nozzle": 3, "offset": [-0.7, 0.4, -0.2]}`, in mm from T0's). On port
  7186, `GET /nozzle.jpg` is the camera's picture now, and `POST /camera`
  takes `{"plugged": false}` or `{"photos": "NAME"}`, another folder of
  photos: another printer's, or a calibration's that failed.
- **Touchscreen** (`m1dpanel.py`, `m1dscreen/`): Sovol's own arm64 programs,
  `sovol_app` and `sovol_ui`, unchanged under `qemu-aarch64` on the printer's
  root file system. They get the panel's drivers: a 480x854 framebuffer, a
  gt9xx touch panel, the backlight's register, and a `libmali.so.0` that draws
  with Mesa. `/screen/` on port 7188 shows it and takes touches (the page's
  Screen card has it as Stock). It is up about 30 seconds after a start. It
  asks for its first setup once, in a new `<run dir>/screen-root`.
  `m1drun.sh sh systemctl restart sovol_ui` restarts it.
  Moonraker is the only network it has: `sovol_app` would register the
  printer at Sovol's servers and look for updates there. So its Wi-Fi page
  finds nothing, and it sees no USB sticks. With `m1drun.sh system` it does.
- **The rest of the printer** (`m1drun.sh system`,
  [`server/m1dstock/`](../m1dstock/README.md)): its whole Debian in a VM, with
  USB (an Ethernet adapter, sticks, the webcam), Wi-Fi and Bluetooth (the
  toolhead cameras, a scale).
- **Programs**: klippy starts the printer's own (`gcode_shell_command`), as
  on the printer. In the tab it can't.
- **Add-ons**: `m1drun.sh sh` is a shell on the emulated printer. `~` is
  `/home/sovol`, and `sudo` and `systemctl restart klipper` or `moonraker`
  work, so an add-on's own installer runs as on the printer.

Tested on 2026-12-25: G28 with Sovol's Z calibration, `QUAD_GANTRY_LEVEL`,
every tool change, a feeder load, and a three-head print with
`START_PRINT` (about 11 minutes). `_TOOL_LOCATE` takes 13 minutes and finds
all six nozzles within 0.03 mm of where they were put. It runs at about real time, and at about
0.8x while it probes the bed.

- **Boot loaders**: each board starts in a boot loader, and programs its own
  flash (`<run dir>/flash/BOARD.bin`). The loader is CanBoot v0.0.1 (now
  Katapult), what Sovol's Klipper brings `flash_can.py` for: a stand-in, as
  Sovol's own loaders aren't in a backup. Flashing: [how](../m1dstock/README.md#flashing-the-boards),
  in the VM. A flashed board keeps its firmware until `m1dsetup.sh` builds a
  newer one or its file is deleted.

Not modeled: Sovol's own boot loaders.
