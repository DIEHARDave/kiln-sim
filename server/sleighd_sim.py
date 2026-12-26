#!/usr/bin/env python3
"""kiln-sim's stand-in for sleighd, the root helper of the Kiln OS plugin
"sleigh" (Sleigh the Demons, kilnos-labs/kiln-sleigh: src/sleighd.c).

On the printer, sleighd lends the touch screen to the game: it stops
HelixScreen, opens /dev/fb0 and the touch panel and starts the game with
them. Here the screen is the page's: while a game runs, the page's Screen
card shows the game (its picture from the game's own /ws-screen, touches
back through POST /touch here) in place of HelixScreen, which keeps
running. Moonraker's side, the plugin's component (moonraker/components/
sleigh.py), is the plugin's own and talks to this as to sleighd:

  /run/sleigh/sock, one connection one session:
    -> start [a b c d e f]   (the touch calibration: not used, the page
                              sends screen pixels)
    -> k                     still here
    -> g TEXT                TEXT goes to the game
    -> stop | kill           end the game (kill: no grace period)
    <- state NAME            starting, running, restoring, idle
    <- g TEXT                a line from the game
    <- end REASON            why the session ended

The game is the plugin's source built for this machine (server/Dockerfile),
with the same options sleighd gives it, except: the screen is a plain file
(-screen FILE), the touch panel a pipe this writes evdev events to, and
the address for the QR code is this sim's (SLEIGH_ADDR: the component reads
the container's address, which a phone can't reach).

HTTP on 127.0.0.1:SLEIGH_CTL (7136; the page's /kiln-sleigh/):
  GET  /state   {"state": NAME, "port": the game's port, "end": last reason}
  POST /touch   {"x": 0-799, "y": 0-479, "down": true|false}, or a list

This file may be distributed under the terms of the GNU GPLv3 license.
"""

import asyncio
import json
import os
import signal
import socket
import struct
import sys
import time

import origins

PLUGIN = os.environ.get("SLEIGH_PLUGIN", "/data/ad5x/plugins/sleigh")
GAME = os.environ.get("SLEIGH_GAME", PLUGIN + "/bin/sleigh-x86")
SAVE = os.environ.get("SLEIGH_SAVE", "/data/printer_data/sleigh")
RUN = os.environ.get("SLEIGH_RUN", "/run/sleigh")
SOCK = RUN + "/sock"
GAMELOG = RUN + "/game.log"
SCREEN = RUN + "/screen.raw"
PORT = int(os.environ.get("SLEIGH_PORT", "8495"))
CTL = int(os.environ.get("SLEIGH_CTL", "7136"))
ADDR = os.environ.get("SLEIGH_ADDR", "")
HEARTBEAT = 10.0    # s without a line from the game: hung (it says H every 1 s)
START = 20.0        # s for its first line
KEEPALIVE = 35.0    # s without a line from the component

EV_SYN, EV_KEY, EV_ABS = 0, 1, 3
SYN_REPORT, BTN_TOUCH, ABS_X, ABS_Y = 0, 0x14a, 0, 1

state = "idle"
last_end = ""
touch_w = None      # the pipe to the game's touch input, while it runs


def log(msg):
    print("sleighd-sim: " + msg, flush=True)


def touch(events):
    """the page's touches as the panel's evdev events"""
    if touch_w is None:
        return False
    t = time.time()
    sec, usec = int(t), int((t % 1) * 1e6)
    out = b""
    for e in events if isinstance(events, list) else [events]:
        x = max(0, min(799, int(e.get("x", 0))))
        y = max(0, min(479, int(e.get("y", 0))))
        down = bool(e.get("down"))
        recs = [(EV_ABS, ABS_X, x), (EV_ABS, ABS_Y, y)] if down else []
        if "down" in e and e.get("edge", True):
            recs.append((EV_KEY, BTN_TOUCH, 1 if down else 0))
        recs.append((EV_SYN, SYN_REPORT, 0))
        out += b"".join(struct.pack("llHHi", sec, usec, *r) for r in recs)
    try:
        os.write(touch_w, out)
    except (BlockingIOError, OSError):
        return False
    return True


class Session:
    def __init__(self, reader, writer):
        self.r, self.w = reader, writer
        self.proc = None
        self.game = None        # the game's end of -ctl (our socket)
        self.started = 0        # 1 started, 2 it has spoken
        self.last_k = self.last_g = time.monotonic()

    def tell(self, line):
        try:
            self.w.write(line.encode() + b"\n")
        except Exception:
            pass

    def set_state(self, s):
        global state
        state = s
        self.tell("state " + s)

    async def start_game(self):
        global touch_w
        os.makedirs(SAVE, exist_ok=True)
        ours, theirs = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM)
        tr, tw = os.pipe()
        os.set_blocking(tw, False)
        try:
            os.unlink(SCREEN)
        except OSError:
            pass
        args = [GAME, "-iwad", PLUGIN + "/data/sleigh.wad", "-bind", "0.0.0.0",
                "-port", str(PORT), "-web", PLUGIN + "/web", "-home", SAVE,
                "-screen", SCREEN, "-depth", "16",
                "-touch", "fd:%d" % tr, "-touchcal", "1 0 0 0 1 0",
                "-ctl", "fd:%d" % theirs.fileno()]
        logf = open(GAMELOG, "wb")
        try:
            self.proc = await asyncio.create_subprocess_exec(
                *args, stdin=asyncio.subprocess.DEVNULL, stdout=logf, stderr=logf,
                pass_fds=(tr, theirs.fileno()), cwd=SAVE, start_new_session=True,
                env={"HOME": SAVE, "PATH": "/usr/bin:/bin"})
        except OSError as e:
            log("the game did not start: %s" % e)
            for fd in (tr, tw):
                os.close(fd)
            ours.close()
            return False
        finally:
            logf.close()
            theirs.close()
        os.close(tr)
        touch_w = tw
        ours.setblocking(False)
        self.game = await asyncio.open_unix_connection(sock=ours, limit=1 << 16)
        self.last_g = time.monotonic() + START - HEARTBEAT
        log("game started (pid %d, port %d)" % (self.proc.pid, PORT))
        return True

    async def stop_game(self, grace):
        global touch_w
        p = self.proc
        if p and p.returncode is None:
            try:
                p.send_signal(signal.SIGTERM if grace else signal.SIGKILL)
                await asyncio.wait_for(p.wait(), 3.0 if grace else 1.0)
            except (ProcessLookupError, asyncio.TimeoutError):
                try:
                    p.kill()
                except ProcessLookupError:
                    pass
                await p.wait()
        if self.game:
            self.game[1].close()
        if touch_w is not None:
            os.close(touch_w)
            touch_w = None

    async def run(self):
        global last_end, state
        why, grace = None, True
        comp = asyncio.ensure_future(self.r.readline())
        gline = None
        pwait = None
        while not why:
            waits = [comp]
            if self.game:
                if gline is None:
                    gline = asyncio.ensure_future(self.game[0].readline())
                waits.append(gline)
            if self.proc:
                if pwait is None:
                    pwait = asyncio.ensure_future(self.proc.wait())
                waits.append(pwait)
            done, _ = await asyncio.wait(waits, timeout=0.5, return_when=asyncio.FIRST_COMPLETED)
            now = time.monotonic()
            if comp in done:
                raw = comp.result()
                if not raw:
                    why = "gone"
                    break
                comp = asyncio.ensure_future(self.r.readline())
                self.last_k = now
                l = raw.decode(errors="replace").rstrip("\n")
                if l == "k":
                    pass
                elif l == "stop":
                    why = "stopped"
                elif l == "kill":
                    why, grace = "stopped", False
                elif l.startswith("g ") and self.started:
                    text = l[2:]
                    if ADDR and (text.startswith("A ") and text != "A -"):
                        text = "A " + ADDR      # the sim's address, not the container's
                    self.game[1].write(text.encode() + b"\n")
                elif (l == "start" or l.startswith("start ")) and not self.started:
                    self.set_state("starting")
                    if not await self.start_game():
                        why = "no_game"
                        break
                    if ADDR:
                        self.game[1].write(("A %s\n" % ADDR).encode())
                    self.started = 1
                else:
                    why = "bad_command"
                    break
            if gline is not None and gline in done:
                raw = gline.result()
                gline = None
                if raw:
                    if self.started == 1:
                        self.started = 2
                        self.set_state("running")
                    self.last_g = now
                    self.tell("g " + raw.decode(errors="replace").rstrip("\n"))
            if self.proc and self.proc.returncode is not None:
                rc = self.proc.returncode
                why = "exit" if rc == 0 else "crashed"
                if rc:
                    log("the game ended with code %d" % rc)
                break
            if self.started and now - self.last_g > HEARTBEAT:
                why, grace = "hung", False
            elif now - self.last_k > KEEPALIVE:
                why = "no_answer"
            await self.w.drain() if not self.w.is_closing() else None
        comp.cancel()
        if gline:
            gline.cancel()
        if pwait and not pwait.done():
            pwait.cancel()
        if self.started:
            self.set_state("restoring")
            await self.stop_game(grace)
            self.set_state("idle")
        state = "idle"
        last_end = why or "stopped"
        self.tell("end " + last_end)
        log("session over: " + last_end)
        try:
            await self.w.drain()
        except Exception:
            pass
        self.w.close()


busy = asyncio.Lock()


async def on_component(reader, writer):
    if busy.locked():
        writer.write(b"end busy\n")
        writer.close()
        return
    async with busy:
        await Session(reader, writer).run()


async def on_http(reader, writer):
    try:
        head = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), 10)
        lines = head.decode(errors="replace").split("\r\n")
        method, path = lines[0].split(" ")[:2]
        heads = {}
        for h in lines[1:]:
            name, _, value = h.partition(":")
            heads[name.strip().lower()] = value.strip()
        n = int(heads.get("content-length") or 0)
        body = await reader.readexactly(n) if n else b""
        if not origins.allowed(heads.get("origin"), heads.get("host")):
            code, out = 403, {"error": "not from the sim's page"}
        elif method == "GET" and path.startswith("/state"):
            code, out = 200, {"state": state, "port": PORT, "end": last_end}
        elif method == "POST" and path.startswith("/touch"):
            ok = touch(json.loads(body or b"{}"))
            code, out = (200, {"ok": True}) if ok else (409, {"error": "no game running"})
        else:
            code, out = 404, {"error": "no such call"}
        data = json.dumps(out).encode()
        writer.write(b"HTTP/1.1 %d X\r\nContent-Type: application/json\r\nCache-Control: no-store\r\n"
                     b"Content-Length: %d\r\nConnection: close\r\n\r\n" % (code, len(data)) + data)
        await writer.drain()
    except Exception:
        pass
    finally:
        writer.close()


async def main():
    os.makedirs(RUN, exist_ok=True)
    try:
        os.unlink(SOCK)
    except OSError:
        pass
    await asyncio.start_unix_server(on_component, SOCK)
    os.chmod(SOCK, 0o666)
    await asyncio.start_server(on_http, "0.0.0.0", CTL)
    log("listening on %s and :%d (game %s, port %d, address %s)" % (SOCK, CTL, GAME, PORT, ADDR or "-"))
    await asyncio.Event().wait()


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        sys.exit(0)
