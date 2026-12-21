# The real HelixScreen on the emulated printer

The page's touchscreen is an HTML copy of HelixScreen's layout. This runs
the real one instead, on a real Moonraker, against the klippy in the
browser tab:

```
tab: klippy (Pyodide) ── /dev/kiln-api ── worker ── websocket /kiln-bridge/
                                                          │ (the page's server)
container kiln-sim-moonraker: bridge.py ── klippy_uds ── Moonraker :7125
container kiln-sim-helix: HelixScreen (home server build) ── Moonraker
                          its screen shared on :7130 ── /helixscreen/ (the page's server)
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

`SCREEN_SIZE` sets the panel: `480x272` (the T1, the default), `1024x600`
(the V400), `800x480` (the Creator 5). The page's server passes
`/helixscreen/` (to :7130) and `/kiln-bridge/` (to :7127) through
(`vite.config.ts`).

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

## Limits

- Files: Moonraker's gcodes folder is its own, not the tab's `/gcodes`, so
  a print started from HelixScreen doesn't find its file yet.
- Moonraker trusts every client: a simulator on the LAN.
