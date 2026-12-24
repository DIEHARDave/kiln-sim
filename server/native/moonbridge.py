#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
# Kiln simulator, boards on the server: native klippy's API socket for the
# stack's Moonraker.
#
# The Moonraker container reaches its klippy through bridge.py, which
# takes one tab on /kiln-bridge/ (server/bridge.py). This takes that place:
# on "open" (a Moonraker connection began) it connects to the native
# klippy's API socket (py/native/kiln_native.py -a) and passes the bytes
# both ways; on "close" it drops that connection. When klippy ends the
# connection (a restart), it sends "reset": Moonraker connects again.
# While this holds the bridge, a tab that runs its own klippy takes over
# (bridge.py's rule): this then steps aside for good and exits (0), so the
# two never take it from each other; start it again to take it back. A
# bridge that goes away otherwise (Moonraker restarting) is tried again
# every few seconds.
#
# moonbridge.py WS_URL KLIPPY_SOCKET
#   (WS_URL: ws://127.0.0.1:7127/kiln-bridge/, the tests' :7227)
#
# This file may be distributed under the terms of the GNU GPLv3 license.
import asyncio, logging, sys

from tornado.websocket import websocket_connect, WebSocketClosedError


async def session(url, path):
    ws = await websocket_connect(url, max_message_size=64 << 20)
    logging.info("holding the bridge at %s for %s", url, path)
    klippy = None  # (reader, writer) to klippy's API socket

    async def from_klippy(reader, writer):
        try:
            while True:
                data = await reader.read(65536)
                if not data:
                    break
                await ws.write_message(data, binary=True)
        except (ConnectionError, WebSocketClosedError):
            pass
        nonlocal klippy
        if klippy is not None and klippy[1] is writer:
            klippy = None
            logging.info("klippy ended the connection: reset")
            try:
                await ws.write_message('reset')
            except WebSocketClosedError:
                pass
        writer.close()

    def drop():
        nonlocal klippy
        if klippy is not None:
            klippy[1].close()
            klippy = None

    while True:
        msg = await ws.read_message()
        if msg is None:
            drop()
            if ws.close_reason == 'another tab took over':
                logging.info("a tab took the bridge: stepping aside")
                return True
            logging.info("bridge gone (%s %s)", ws.close_code, ws.close_reason)
            return False
        if isinstance(msg, bytes):
            if klippy is not None:
                klippy[1].write(msg)
        elif msg == 'open':
            drop()
            try:
                reader, writer = await asyncio.open_unix_connection(path)
            except OSError as e:
                # klippy isn't up: Moonraker's connection ends, it tries again
                logging.info("no klippy at %s (%s)", path, e)
                await ws.write_message('reset')
                continue
            klippy = (reader, writer)
            asyncio.ensure_future(from_klippy(reader, writer))
            logging.info("Moonraker connected to klippy")
        elif msg == 'close':
            drop()


async def main(url, path):
    while True:
        try:
            if await session(url, path):
                return
        except OSError as e:
            logging.info("bridge %s: %s", url, e)
        await asyncio.sleep(3)


if __name__ == '__main__':
    logging.basicConfig(level=logging.INFO, format='moonbridge: %(message)s')
    asyncio.run(main(sys.argv[1], sys.argv[2]))
