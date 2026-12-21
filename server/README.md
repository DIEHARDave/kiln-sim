# The real HelixScreen on the emulated printer

The page's touchscreen is an HTML copy of HelixScreen's layout. This runs
the real one instead, on a real Moonraker, against the klippy in the
browser tab:

```
tab: klippy (Pyodide) ── /dev/kiln-api ── worker ── websocket /kiln-bridge/
                                                          │ (the page's server)
container kiln-sim-moonraker: bridge.py ── klippy_uds ── Moonraker :7125
containers kiln-sim-helix-*: HelixScreen (home server build) ── Moonraker,
                          one per version and panel size, on :7130-7135
                          ── /helixscreen/<ver>/<w>x<h>/ (the page's server) ── iframe in the bezel
```

- `bridge.py` serves `klippy_uds` to Moonraker and passes the bytes to and
  from the tab. One tab at a time: a new one takes over.
- In the tab, `py/kiln_lockstep.py` hands them to klippy's own `webhooks`
  (a `ClientConnection` on `/dev/kiln-api`, `src/emu/klippyhost.js`), so
  Moonraker sees klippy as it would over its socket.
- HelixScreen is Preston Brown's home server image
  (`ghcr.io/prestonbrown/helixscreen-homeserver`), headless, with Screen
  Sharing on.

## Run

```
docker compose -f server/docker-compose.yml up -d --build
```

HelixScreen picks its layout at start, so there is one for each panel
size, and one set for each version the page offers:

| version | 480x272 (T1) | 1024x600 (V400) | 800x480 (Creator 5) |
| --- | --- | --- | --- |
| `kiln`: Kiln OS's (kiln-os `HELIXSCREEN_VERSION`, now 1.2.0-beta.1) | :7130 | :7131 | :7132 |
| `dev`: HelixScreen's dev builds | :7133 | :7134 | :7135 |

All of them are on the one Moonraker all the time. Idle, each takes about
30 MB and under 1% of a core. The page's server passes
`/helixscreen/<ver>/<w>x<h>/`, `/kiln-bridge/` (to :7127) and `/moonraker/`
through (`vite.config.ts`), the screens with the page's cross-origin
isolation headers, since the page frames them.

An emulated printer's tab (QEMU: `?engine=emulated`) asks the page's
server for Moonraker when it opens; when Moonraker answers, the tab serves
it its klippy through the bridge and shows the real HelixScreen. Without
the containers the page is as it always was (the kilnos.org build never
asks). The newest tab has the bridge; an older one stops trying. In the
page, the Screen card's **Sim screen | HelixScreen** switch and the
Simulator Settings card's **HelixScreen** version only change what the
bezel shows: the printer, Moonraker and every HelixScreen keep running, mid
print too. Stop the containers with
`docker compose -f server/docker-compose.yml stop`.

## The screen outside the page

Each HelixScreen is also on its own, for a browser window, a tablet or a
phone on the LAN: the page's **Open it in its own window** link
(`/helixscreen/<ver>/<w>x<h>/` on the page's server), or each container's
Screen Sharing directly: `http://<sim host IP>:<port>/` (the table above).
Touch needs the
host as an IP address: HelixScreen refuses it with a host name.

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
The deltas run Kiln OS's config of that printer by default, with its
`PRINT_START`, macros and extras (`py/kiln_flsun_config.py`); the Simulator
Settings card's **Printer config** switches to the bare hardware config
(`&config=stock`), and on the Creator 5 to Kiln's tool changer
(`&config=kiln`). That one restarts the printer.

## Which printer HelixScreen shows

The tab's klippy gives the stock host name of its printer (`FLSunT1Pro`,
`flsun-v400`), which is what HelixScreen's printer database knows it by.
HelixScreen detects the printer only when it has none saved, though, and
every screen here is on the one Moonraker, so each would keep whichever
printer ran first. The compose file sets each screen's printer on start
instead (`HELIX_PRINTER_TYPE`, a name from HelixScreen's
`printer_database.json`, and `HELIX_PRINTER_NAME`). The tab also writes its
printer's name to Mainsail's and Fluidd's settings in Moonraker.

## Limits

- Moonraker trusts every client: a simulator on the LAN.
