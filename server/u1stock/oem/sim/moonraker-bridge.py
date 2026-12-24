#!/usr/bin/python3
# Kiln simulator: the stock U1's screen (gui) talks to Moonraker over
# /home/lava/printer_data/comms/moonraker.sock. In the sim, Moonraker runs
# on the host (with the emulated U1's klippy behind it), so this replaces
# the guest's Moonraker with a bridge: each ETX-terminated JSON-RPC message
# on the socket becomes a websocket message to the host's Moonraker, and
# back. The host's address comes from /oem/sim/moonraker (host:port).
import asyncio
import os
import sys

from tornado.websocket import websocket_connect

SOCK = '/home/lava/printer_data/comms/moonraker.sock'


def target():
    try:
        with open('/oem/sim/moonraker') as f:
            return f.read().strip()
    except OSError:
        return '10.0.2.2:7125'


def log(*a):
    print(*a, file=sys.stderr, flush=True)


async def client(reader, writer):
    url = 'ws://%s/websocket' % target()
    try:
        ws = await websocket_connect(url, max_message_size=64 << 20)
    except Exception as e:
        log('bridge: no Moonraker at', url, e)
        writer.close()
        return
    log('bridge: connected to', url)

    async def up():
        buf = b''
        while True:
            data = await reader.read(65536)
            if not data:
                break
            buf += data
            while b'\x03' in buf:
                msg, buf = buf.split(b'\x03', 1)
                await ws.write_message(msg.decode('utf-8', 'replace'))
        ws.close()

    async def down():
        while True:
            msg = await ws.read_message()
            if msg is None:
                break
            if isinstance(msg, str):
                msg = msg.encode()
            writer.write(msg + b'\x03')
            await writer.drain()
        writer.close()

    await asyncio.gather(up(), down(), return_exceptions=True)
    log('bridge: client gone')


async def main():
    os.makedirs(os.path.dirname(SOCK), exist_ok=True)
    try:
        os.unlink(SOCK)
    except FileNotFoundError:
        pass
    server = await asyncio.start_unix_server(client, SOCK)
    os.chmod(SOCK, 0o777)
    log('bridge: listening on', SOCK, 'for', target())
    async with server:
        await server.serve_forever()


asyncio.run(main())
