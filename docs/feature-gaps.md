# Feature gaps

What the simulator doesn't do yet, on the default page (Kiln OS's Klipper
with HelixScreen). The goal is at least a stand-in for every feature in
every HelixScreen menu: something that does what the printer would, or
says plainly why it can't here. Quick wins first, the longer work after.

Last reviewed 2026-12-20, at kiln-sim 6b7f9ac (released to /sim/).

## Quick wins

- **Plugin install.** Settings → Plugins lists Kiln's plugin catalog
  (`/usr/share/ad5x/plugin-catalog.json`), but Install stops with a
  friendly "the simulator runs no programs and has no network" error
  (`py/kiln_lockstep.py`). A pretend install could mark the plugin
  installed and list it, without running anything.
- **Seeing the part.** The 3D view's default camera frames the whole
  printer, so a 20 mm cube is a few pixels. Add a view that looks at the
  bed (a button next to "Clear the bed", or a preset).
- **Multi-filament lanes.** The lanes are empty. This is probably what
  the real Creator 5 Pro shows too: check it on the printer before
  changing anything.

## Pages not opened yet

Each of these may work, half work or do nothing. Open each one, then wire
it up or give it a stand-in.

- About
- Theme Colors
- Printer Manager: the printer's details
- Calibration wizards: input shaper, PID tuning, belt tension
- Filament load and unload (they heat the hotend first: the hotends are
  modeled, `src/emu/thermal.js`)

## Needs a decision

- **"Z-offset is auto-saved by firmware".** HelixScreen's printer
  database marks the Creator 5 and Creator 5 Pro
  `z_offset_calibration_strategy: firmware_managed`, so Tune says this.
  Under Kiln OS it's wrong: a babystep belongs to the print and is not
  saved. The fix goes in HelixScreen's printer database (or Kiln OS), not
  the simulator.

## Longer work

- **Camera.** A webcam feed for HelixScreen's camera view: the 3D view
  rendered from a chamber or toolhead angle.
- **Timelapse.** Needs the camera.
- **Time zone.** The setting isn't wired up yet.

## Decided, not gaps

- **Other printers on the network.** Not needed: the Printer Manager only
  finds this printer.
- **Color depth.** The browser build draws in 32-bit (XRGB8888, as
  HelixScreen's desktop builds; `lv_conf.h` picks 16-bit RGB565 only for
  the low-memory printer builds, the AD5X and Creator 5 among them). That
  is the simple path: the frames go to the canvas nearly as they are.
  16-bit would only imitate the panel's gradient banding, at the cost of
  a conversion per pixel per frame. It stays 32-bit.
- **The bed heater.** Modeled on Kiln OS's Klipper
  (`src/emu/thermal.js`, fit to the Creator 5 Pro's own klippy logs). The
  "its heater isn't emulated yet" note in `KlippyTransport.push`
  (`src/emu/emuprinter.ts`) is for the QEMU engine's config
  (`?engine=emulated`, development only), which has only the bed's sensor.
- **What matches the real printer** (checked; no change): Ethernet "Not
  connected" (the printer is on Wi-Fi), USB files "--" until a stick is
  read, an empty console at load, "No mesh loaded" (Klipper doesn't load
  the default mesh by itself).
