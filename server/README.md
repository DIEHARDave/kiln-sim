# The real HelixScreen on the emulated printer

The page's touchscreen is an HTML copy of HelixScreen's layout. This runs
the real one instead, Kiln OS's build of it, on a real Moonraker, against
the klippy in the browser tab, both on one container: the printer's host.

```
tab: klippy (Pyodide) ── /dev/kiln-api ── worker ── websocket /kiln-bridge/
                                                          │ (the page's server)
container kiln-sim-moonraker (the printer's host):
    bridge.py ── klippy_uds ── Moonraker :7125
    screend.py :7139 ── HelixScreen (Kiln OS's, this printer's) ── Moonraker
                        Screen Sharing :7130 ── /helixscreen/ (the page's server)
                                             ── iframe in the bezel
```

- `bridge.py` serves `klippy_uds` to Moonraker and passes the bytes to and
  from the tab. One tab at a time: a new one takes over.
- In the tab, `py/kiln_lockstep.py` hands them to klippy's own `webhooks`
  (a `ClientConnection` on `/dev/kiln-api`, `src/emu/klippyhost.js`), so
  Moonraker sees klippy as it would over its socket.
- `screend.py` runs the printer's screen beside Moonraker, as the printer
  does: one HelixScreen at a time, the one the page's printer and Kiln OS
  build have (`POST /screen`, `/kiln-screen/` on the page's server). The
  one running before stops. Its CPU and memory are the host's, under the
  host's limits (below), and the Host load card shows each process.

## Run

First Kiln OS's HelixScreen builds, which no registry has: build them once,
from a Kiln OS checkout (below; about an hour each on 4 cores):

```
server/helix-vendored.sh <Kiln OS tree>
```

or use stock HelixScreen for them, without Kiln's screens, by putting
Preston's image in the environment (or an env file):

```
export KS_HELIX_KILN_FLSUN=ghcr.io/prestonbrown/helixscreen-homeserver:1.2.0-beta.1
export KS_HELIX_KILN_C5=$KS_HELIX_KILN_FLSUN
export KS_HELIX_KILN_AD5X=$KS_HELIX_KILN_FLSUN
export KS_HELIX_U1=$KS_HELIX_KILN_FLSUN
```

Then start everything:

```
docker compose -f server/docker-compose.yml up -d --build --remove-orphans
```

The image takes Kiln OS's HelixScreen builds from three local images, one
for each set of patches Kiln OS applies: `kiln-sim/helixscreen-homeserver:
kiln-flsun` (the T1 and V400), `:kiln-c5` (the Creator 5 Pro) and
`:kiln-ad5x` (the AD5X), each the version kiln-os pins
(`HELIXSCREEN_VERSION`, now 1.2.0-beta.1) with
`buildroot/patches/shared/helixscreen` and the printer's own, built with
Kiln's options. `server/helix-vendored.sh <Kiln OS tree> [flsun|c5|ad5x]`
builds them (about an hour each on 4 cores); `KS_HELIX_KILN_FLSUN`,
`KS_HELIX_KILN_C5` and `KS_HELIX_KILN_AD5X` name other images. Kiln OS's
release and development branch pin the same HelixScreen, so one build
serves both. They go in at `/opt/helix/<image>/`; each printer keeps its
own settings in the host's volume (`/data/helix/<printer>/`).

HelixScreen picks its layout at start (`-s`, the printer's panel) and
keeps the printer it is set to (below), so `screend.py` starts it for
the printer: the T1 480x272, the V400 1024x600, the Creator 5 and the
AD5X 800x480. The page's server passes `/helixscreen/` (to :7130),
`/kiln-screen/` (to :7139), `/kiln-bridge/` (to :7127) and `/moonraker/`
through (`vite.config.ts`), the screen with the page's cross-origin
isolation headers, since the page frames it.

An emulated printer's tab (QEMU: `?engine=emulated`) asks the page's
server for Moonraker when it opens; when Moonraker answers, the tab serves
it its klippy through the bridge and asks the host for its screen (with
the owner's time zone: this server keeps UTC). Without the container the
page is as it always was (the kilnos.org build never asks). The newest tab
has the bridge; an older one stops trying. The Screen card's **Sim screen
| HelixScreen** switch only changes what the bezel shows: the printer,
Moonraker and its HelixScreen keep running, mid print too. The Simulator
Settings card's **OS build** (Kiln OS Release, Dev, Stock firmware)
restarts the printer on that build. Stock firmware is the maker's own
system without Kiln OS, where the sim has it: the T1's stock host
(server/stock/: FLSun's system, Klipper and Moonraker, the mainboard on
FLSun's MCU firmware). Then the tab runs no board or klippy and no
HelixScreen runs here: the page follows the stock host's Moonraker
(`/stock-moonraker/`, src/emu/stockprinter.ts) and shows its screen. Stop the containers with
`docker compose -f server/docker-compose.yml stop`.

## The screen outside the page

The HelixScreen is also on its own, for a browser window, a tablet or a
phone on the LAN: the page's **Open it in its own window** link
(`/helixscreen/` on the page's server), or Screen Sharing directly:
`http://<sim host IP>:7130/`. Touch needs the host as an IP address:
HelixScreen refuses it with a host name.

## Files and slicers

Moonraker keeps the G-code files. A file dropped on the page is uploaded to
it too, and when a print starts (HelixScreen, Mainsail, a slicer, the
console's `SDCARD_PRINT_FILE`), the tab's klippy fetches the file from
Moonraker into its own `/gcodes` first (`/moonraker/` on the page's
server).

Moonraker is on the LAN at port 7125, with `[octoprint_compat]`. To send
prints from OrcaSlicer as to a real printer: in the printer's connection
settings pick **Octo/Klipper** and the host `http://<sim host>:7125`.
**Upload and Print** starts the job on the emulated printer open in the
tab.

The slicer's start G-code needs the macros it calls (`PRINT_START` ...).
Every printer runs Kiln OS's config of it by default, with its
`PRINT_START`, macros and extras (`py/kiln_flsun_config.py`,
`kiln_c5_config.py`, `kiln_ad5x_config.py`), from Kiln OS's latest
release where it has the printer and the development branch otherwise.
The Simulator Settings card's **OS build** switches to the other
(`&build=release`, `&build=dev`) or to the maker's own firmware
(`&build=stock`, the T1 only: above). That restarts the printer.

## Which printer HelixScreen shows

The tab's klippy gives the stock host name of its printer (`FLSunT1Pro`,
`flsun-v400`, `ad5x`), which is what HelixScreen's printer database knows
it by. HelixScreen detects the printer only when it has none saved,
though, and its home server build comes with its setup done, so
`screend.py` sets the printer in its settings on each start
(`printers.default.type`, a name from HelixScreen's
`printer_database.json`, and `printer_name`). The tab also writes its
printer's name to Mainsail's and Fluidd's settings in Moonraker.

## The printer's host

On the printer, Moonraker and HelixScreen run on a small ARM board; here
they have a Xeon. `limits.py` (the `limits` service, `127.0.0.1:7128`,
`/kiln-limits/` on the page's server) puts them under the CPU and memory
of a printer's host, live through Docker's API (nothing restarts), so a
plugin or a client that would strain the printer strains them here too.
They share the one container, as they share the printer's board: its
limit is Moonraker's share and HelixScreen's together, its memory what
was free on the printer plus what both used. The page's Simulator Settings
card has **Printer host** (Off, T1 host, V400 host), and the **Host load**
card shows the host's CPU against that limit and its memory, and each
process on it (Moonraker, HelixScreen, the bridge: `screend.py /procs`),
every 2 s.

The numbers were measured on the printers running Kiln OS, idle, on
2026-12-21, against ai-apps (Xeon E5-2699 v4):

| | T1 (RV1109) | V400 (Speeder Pad) |
|---|---|---|
| cores | 2x Cortex-A7 1.5 GHz | 4x Cortex-A7 1.5 GHz |
| memory free (klippy, Moonraker, HelixScreen running) | 871 MB of 1 GB | 835 MB of 1 GB |
| Python per core (a loop; JSON) | 14.9x, 14.0x slower | 11.3x, 9.5x slower |
| native per core (md5) | 2.8x slower | 1.8x slower |
| Moonraker `/server/config`, `/server/info` (median) | 16.4, 8.9 ms | 10.6, 7.0 ms |
| the same here under its limits | 14.7, 9.4–12.3 ms | 9.9, 6.4 ms |
| the same here with none | 1.9, 1.5 ms | |

Moonraker is one Python process, so its CPU share is set from its own
requests' times (0.138 of a core for the T1, 0.19 for the V400), not from
the host's core count. HelixScreen gets two of the host's cores, each that
much slower (native); the container gets the two shares added. Memory:
what was free on the printer plus what both used there; no swap (the
printers have none).

The CPU limit is a CFS quota with a short period (the quota 1 ms, the
period 1 ms divided by the share): with Docker's default 100 ms period a
request of a few milliseconds runs at full speed before the quota bites,
and only the slow tail would show the host.

Unlike the printer, this Moonraker has six HelixScreens and the page as
clients, so its load reads higher than the printer's at the same moment;
`docker compose -f server/docker-compose.yml stop` the screens the page
isn't showing for a closer match. klippy itself runs in the page, not
here: these limits don't slow it.

The service has Docker's socket (root on this machine, in effect): it
listens on this machine only and updates only the `kiln-sim-*` containers.
A container that starts (recreated, restarted) gets the chosen host's
limits again. Docker can't take a limit away: Off gives the containers
the whole server instead.

## The camera

The Peripherals card's USB camera is `camera.py`, in Moonraker's
container's network (`network_mode: service:moonraker`) on port 80, as
Kiln serves its cameras: ustreamer behind nginx at `/webcam/`
(`/webcam/stream`, `/webcam/snapshot`, `?action=stream|snapshot`). Plugged
in, it adds Kiln's webcam to Moonraker's list ("Chamber/Bed",
`mjpegstreamer-adaptive`, relative URLs); HelixScreen opens those against
Moonraker's host, `http://moonraker/webcam/...`, as on the printer.
Unplugged, the webcam is disabled and the URLs answer 502. The picture is
the page's: 640x480 JPEG frames of the chamber from the 3D view, POSTed
to `/kiln-camera/frame` (:7129, the test stack's :7229) five times a
second while someone watches, else once every five. Frames are taken from
the sim's own page only (`origins.py`), up to 4 MB each. The printer host's
limits leave this container alone: it renders nothing a printer would.

## Sleigh the Demons

The Kiln OS plugin `sleigh` (kilnos-labs/kiln-sleigh, `SLEIGH_REF` in the
Dockerfile): a Christmas game on the printer's 800x480 screen with phones
as gamepads. Moonraker's image has the plugin at `/data/ad5x/plugins/sleigh`
with its game built for this machine from the plugin's source, and Kiln
OS's Moonraker patch that loads the enabled plugins' components
(`moonraker-plugin-components.patch`, kiln-os's 0002); `entrypoint.sh`
enables its component (`[sleigh]`). `sleighd_sim.py` stands in for its
root helper (`sleighd`): it starts the game with a plain file for a
screen and a pipe for a touch panel, and tells the page (`/kiln-sleigh/`,
:7136, the test stack's :7236) when the game has the screen. The page then
shows the game's own screen stream over the Screen card and sends touches
back (src/sleighscreen.ts). The game's page is on the LAN at :8495 (test
:8595); the QR code gives `KS_LAN_ADDR` (10.0.1.169), not the container's
address. The macros come from the Add-ons card (the AD5X, or the
Creator 5 Pro on Kiln OS's config: **Sleigh the Demons**, Installed), which includes the
plugin's `plugin.cfg` (py/stage.sh, `SLEIGH`). Kiln's speaker module runs
without its player thread here (py/kiln_shims.py `NoSpeaker`): there is no
speaker. Toolhead moves are not tried yet.

## A second stack for tests

Tests that drive a hidden page (a browser with no window) take the
Moonraker their page bridges to, and the screens on it. So they get their
own: the same compose file with `server/test.env`, other container names,
volumes and ports (Moonraker :7225, the bridge :7227, limits :7228,
HelixScreen :7230-7235). A dev server on it with `KS_ENV`:

```sh
docker compose --env-file server/test.env -f server/docker-compose.yml up -d --build
KS_ENV=server/test.env npx vite --port 5174 --strictPort
```

The page's stack stays as it was; `limits.py` touches its own stack's
containers only (by compose project).

## Limits

- Moonraker trusts every client on this machine and the private networks,
  as a printer's does: keep its port off the internet.

## Who may use it

- Moonraker: clients on private addresses, and web pages on this machine or
  the LAN (`moonraker.conf`). It runs as a user of its own, not root, and its
  config is read-only: change `server/moonraker.conf` and start it again
  with `--build`.
- `limits.py`, the bridge, `screend.py` and `sleighd_sim.py`: only the sim's own page (`origins.py`), so
  another site open in the browser can't stop the containers or take the
  printer.
- The page's server (Vite) and these answer to an IP address, `localhost`,
  a `.local` or `.lan` name. For another name set `KS_HOSTS` (comma-separated)
  for both `docker compose` and `npm run dev`.

`npm run test:py` (`python3 -m unittest discover server`) tests `limits.py`, `camera.py`,
`bridge.py` and `origins.py` (the bridge's need `tornado`), and `py/`'s
Python on this machine's.
