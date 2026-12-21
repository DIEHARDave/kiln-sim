# The real HelixScreen on the emulated printer

The page's touchscreen is an HTML copy of HelixScreen's layout. This runs
the real one instead, on a real Moonraker, against the klippy in the
browser tab:

```
tab: klippy (Pyodide) ── /dev/kiln-api ── worker ── websocket /kiln-bridge/
                                                          │ (the page's server)
container kiln-sim-moonraker: bridge.py ── klippy_uds ── Moonraker :7125
containers kiln-sim-helix*: HelixScreen (home server build) ── Moonraker,
                          one per panel size, shared on :7130-7132
                          ── /helixscreen/<w>x<h>/ (the page's server) ── iframe in the bezel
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
docker volume create kiln-sim-helix-config
docker compose -f helix/docker-compose.yml up -d --build
```

HelixScreen picks its layout at start, so there is one for each panel
size: `480x272` (the T1) on :7130, `1024x600` (the V400) on :7131,
`800x480` (the Creator 5) on :7132, all on the one Moonraker. Idle, each
takes about 30 MB and under 1% of a core. The page's server passes
`/helixscreen/<w>x<h>/` and `/kiln-bridge/` (to :7127) through
(`vite.config.ts`), the screens with the page's cross-origin isolation
headers, since the page frames them. The page frames the one its
printer's profile names (`screen`) in the bezel, in place of its own
panel.

It is off unless asked for. On an emulated printer, tick **Real
HelixScreen** in the top bar (the page reloads with `&helix`), or open
one with `&helix`, for example `/?engine=emulated&printer=flsunt1&helix`.
Untick it (or leave `&helix` out) and the page runs as before: no
`/dev/kiln-api`, no websocket, nothing for Moonraker to reach. With it on
and the containers stopped, the printer runs as before too; the worker
tries the bridge again every 5 s. Stop the containers with
`docker compose -f helix/docker-compose.yml stop`. Its worker connects to the
bridge; Moonraker connects to its klippy within a few seconds; the screen
is at `/helixscreen/`.

## The screen outside the page

Each HelixScreen is also on its own, for a browser window, a tablet or a
phone on the LAN: the page's **Open it in its own window** link
(`/helixscreen/<w>x<h>/` on the page's server), or each container's
Screen Sharing directly: `http://<sim host IP>:7130/` (T1, 480x272),
`:7131` (V400, 1024x600), `:7132` (Creator 5, 800x480). Touch needs the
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
**Upload and Print** starts the job on the printer open in the tab (with
`&helix`).

The slicer's start G-code needs the macros it calls (`PRINT_START` ...).
The emulated printers' own configs are bare hardware; tick **Kiln OS
config** (`&config=kiln`) for Kiln OS's config of that printer, with its
`PRINT_START`, macros and extras (the T1's and V400's from
`py/kiln_flsun_config.py`, the Creator 5's tool changer).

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
