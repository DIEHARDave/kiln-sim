#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
# Kiln simulator: the emulated Sovol M1D's Bluetooth. The chip on the VM's
# ttyS1 (H4, as Sovol's hciattach sets it up) is Bumble's software
# controller with a real M1D's version numbers; in the air around it are
#  - the two cameras on the toolheads that Sovol's X calibration takes its
#    pictures with (soc_ble_host_service, hostctl, ble_pair_tool), with the
#    addresses the printer is paired with
#  - a filament scale, a Renpho ES-SNG01, which isn't the printer's: a
#    thing for an add-on to find
#
# usage: m1dradio.py RUN_DIR PAIR_FILE WORLD_PORT    (m1dsystem.py starts it)
# What is there comes from RUN_DIR/system.json: "xcam1", "xcam2" (bool) and
# "scale" (null, or the grams on it).
import asyncio, json, logging, os, struct, sys, time, urllib.request, zlib

from bumble import hci
from bumble.att import Attribute
from bumble.controller import Controller
from bumble.core import AdvertisingData, PhysicalTransport, UUID
from bumble.device import Device, DeviceConfiguration
from bumble.gatt import Characteristic, CharacteristicValue, Service
from bumble.host import Host
from bumble.link import LocalLink
from bumble.transport.common import AsyncPipeSink
from bumble.transport.unix import open_unix_client_transport

import m1dxcam

RUN, PAIR, WORLD = os.path.realpath(sys.argv[1]), sys.argv[2], sys.argv[3]
CHIP = '02:4B:49:4C:4E:01'
SCALE = '02:4B:49:4C:4E:10'
# a camera's address when the printer is paired with none
CAMERA = {'cam1': '02:4B:49:4C:4E:21', 'cam2': '02:4B:49:4C:4E:22'}


def log(*args):
    print('m1dradio:', *args, flush=True)


class Air(LocalLink):
    # (the controllers here have public addresses; Bumble's link takes the
    # random one for the sender)
    def send_acl_data(self, sender_controller, destination_address, transport, data):
        if transport != PhysicalTransport.LE:
            return super().send_acl_data(sender_controller, destination_address, transport, data)
        to = self.find_le_controller(destination_address)
        source = next((c.self_address for c in sender_controller.le_connections.values()
                       if c.peer_address == destination_address), sender_controller.public_address)
        if to is not None:
            asyncio.get_running_loop().call_soon(to.on_link_acl_data, source, transport, data)


class Chip(Controller):
    hci_version = lmp_version = 13
    hci_revision = lmp_subversion = 11
    manufacturer_company_identifier = 2875
    le_acl_data_packet_length = 251
    supported_max_tx_octets = supported_max_rx_octets = suggested_max_tx_octets = 251
    acl_data_packet_length = 1021
    total_num_acl_data_packets = 9
    total_num_le_acl_data_packets = 9
    # (scans the old way, all the printer's kernel knows)
    le_features = Controller.le_features & ~(hci.LeFeatureMask.LE_EXTENDED_ADVERTISING
                                             | hci.LeFeatureMask.LE_PERIODIC_ADVERTISING)
    heard = frozenset()

    def on_hci_le_set_scan_enable_command(self, command):
        self.heard = set()
        return super().on_hci_le_set_scan_enable_command(command)

    def on_advertising_pdu(self, pdu):
        # (Bumble's own reports give the advertisement as the scan response)
        scan, self.le_scan_enable = self.le_scan_enable, False
        super().on_advertising_pdu(pdu)
        self.le_scan_enable = scan
        a = pdu.advertiser_address
        if not scan or (self.filter_duplicates and a in self.heard):
            return
        self.heard.add(a)
        sender = self.link.find_le_controller(a)
        Event = hci.HCI_LE_Advertising_Report_Event
        for kind, data in ((Event.EventType.ADV_IND, pdu.data),
                           (Event.EventType.SCAN_RSP, sender.le_legacy_advertiser.scan_response_data if sender else b'')):
            self.send_hci_packet(Event([Event.Report(event_type=kind, address_type=a.address_type, address=a,
                                                     data=bytes(data), rssi=-50)]))


def peripheral(air, name, address, services):
    c = Chip(name, link=air, public_address=address)
    c.total_num_le_acl_data_packets = 64
    device = Device(config=DeviceConfiguration(name=name, address=hci.Address(address, hci.Address.PUBLIC_DEVICE_ADDRESS),
                                               le_privacy_enabled=False),
                    host=Host(c, AsyncPipeSink(c)))
    device.add_services(services)
    return device


class Thing:
    # one that comes and goes: advertises until connected, again after
    def __init__(self, air, name, address):
        self.air, self.name, self.address = air, name, address
        self.device = self.link = None

    async def on(self):
        self.device = peripheral(self.air, self.name, self.address, self.services())
        self.device.on('connection', self._connected)
        await self.device.power_on()
        await self.device.start_advertising(
            own_address_type=hci.OwnAddressType.PUBLIC, auto_restart=True,
            advertising_data=bytes(AdvertisingData(self.advert())),
            scan_response_data=bytes(AdvertisingData([(AdvertisingData.COMPLETE_LOCAL_NAME, self.name.encode())])))
        log(self.name, self.address, 'on')

    def _connected(self, connection):
        self.link = connection
        log(self.name, 'connected')

        def gone(reason):
            self.link = None
            log(self.name, 'disconnected', reason)
        connection.on('disconnection', gone)

    async def off(self):
        d, self.device = self.device, None
        if self.link:
            await self.link.disconnect()
        await d.stop_advertising()
        await d.power_off()
        await asyncio.sleep(0.2)
        self.air.remove_controller(next(c for c in self.air.controllers if c.name == self.name))
        log(self.name, 'off')

    def advert(self):
        return [(AdvertisingData.FLAGS, bytes([6]))]


def crc16(data):
    c = 0xffff
    for b in data:
        c ^= b
        for _ in range(8):
            c = c >> 1 ^ (0xa001 if c & 1 else 0)
    return c


class Camera(Thing):
    # soc_ble_host_service's protocol. Control frames (both ways on one
    # characteristic): 55AA, version 1, type, sequence, length, payload,
    # CRC-16. Pictures: chunks of a JPEG notified on the other one, the host
    # acknowledges every 16th.
    SERVICE = '12345678-1234-5678-1234-56789abc0000'
    CTRL, DATA = SERVICE[:-1] + '1', SERVICE[:-1] + '2'
    HELLO_REQ, HELLO_RSP, CAPTURE_REQ, CAPTURE_RSP, IMAGE_START, IMAGE_END, RESULT_ACK, RESULT_NACK, ABORT = range(1, 10)
    CHUNK, WINDOW = 480, 16

    def __init__(self, air, which, address, boot):
        super().__init__(air, 'CAM_A' if which == 'cam1' else 'CAM_B', address)
        self.which, self.boot = which, boot
        self.seq = self.image = 0
        self.acked = asyncio.Event()
        self.last_ack = -1
        self.busy = None

    def services(self):
        self.ctrl = Characteristic(self.CTRL, Characteristic.Properties.WRITE | Characteristic.Properties.WRITE_WITHOUT_RESPONSE
                                   | Characteristic.Properties.NOTIFY, Attribute.WRITEABLE,
                                   CharacteristicValue(write=self._written))
        self.data = Characteristic(self.DATA, Characteristic.Properties.NOTIFY, Attribute.READABLE, b'')
        return [Service(self.SERVICE, [self.ctrl, self.data])]

    async def send(self, kind, payload):
        f = struct.pack('<HBBHH', 0x55aa, 1, kind, self.seq & 0xffff, len(payload)) + payload
        self.seq += 1
        await self.device.notify_subscribers(self.ctrl, f + struct.pack('<H', crc16(f)))

    async def _written(self, connection, value):
        if len(value) < 10 or struct.unpack_from('<HB', value) != (0x55aa, 1) \
                or len(value) != struct.unpack_from('<H', value, 6)[0] + 10 \
                or crc16(value[:-2]) != struct.unpack_from('<H', value, len(value) - 2)[0]:
            return
        kind, p = value[3], value[8:-2]
        if kind == self.HELLO_REQ:
            fw = b'1.0.0'
            name = self.name.encode()
            up = int((time.monotonic() - self.boot) * 1000)
            asyncio.ensure_future(self.send(self.HELLO_RSP, bytes([len(name)]) + name + bytes([len(fw)]) + fw
                                            + struct.pack('<IBQ', 1, 0, up)))
        elif kind == self.CAPTURE_REQ and len(p) >= 6:
            if self.busy and not self.busy.done():
                self.busy.cancel()
            self.busy = asyncio.ensure_future(self._capture(struct.unpack_from('<I', p)[0], p[5]))
        elif kind == self.RESULT_ACK and len(p) >= 2:
            self.last_ack = struct.unpack_from('<H', p)[0]
            self.acked.set()
        elif kind in (self.RESULT_NACK, self.ABORT) and self.busy:
            self.busy.cancel()

    async def _capture(self, request, quality):
        try:
            state = await asyncio.to_thread(world)
            jpg = await asyncio.to_thread(m1dxcam.jpeg, state, self.which, quality)
        except Exception as e:
            log(self.name, 'no picture: %r' % e)
            return await self.send(self.CAPTURE_RSP, struct.pack('<IH', request, 2))
        await self.send(self.CAPTURE_RSP, struct.pack('<IH', request, 0))
        self.image += 1
        n = -(-len(jpg) // self.CHUNK)
        await self.send(self.IMAGE_START, struct.pack('<IIIHHIHHI', request, self.image, len(jpg), self.CHUNK, n,
                                                      zlib.crc32(jpg), m1dxcam.W, m1dxcam.H, 0))
        self.last_ack = -1
        for i in range(n):
            part = jpg[i * self.CHUNK:(i + 1) * self.CHUNK]
            f = struct.pack('<IHH', self.image, i, len(part)) + part
            await self.device.notify_subscribers(self.data, f + struct.pack('<H', crc16(f)))
            if (i + 1) % self.WINDOW == 0 or i + 1 == n:
                while self.last_ack < i:
                    self.acked.clear()
                    await asyncio.wait_for(self.acked.wait(), 10)
        await self.send(self.IMAGE_END, struct.pack('<IIHH', request, self.image, n, 0))
        log(self.name, 'picture %d: %d bytes' % (self.image, len(jpg)))


class Scale(Thing):
    # weight frames on 1A12, the tare on 1A11, as a real one's
    TARE = bytes([0x55, 0xAA, 0x97, 0x00, 0x01, 0x01, 0x98])

    def __init__(self, air):
        super().__init__(air, 'ES-SNG01', SCALE)
        self.grams = self.zero = 0
        self.changed = 0.0

    def services(self):
        self.weight = Characteristic(UUID.from_16_bits(0x1A12), Characteristic.Properties.NOTIFY, Attribute.READABLE, b'')
        cmd = Characteristic(UUID.from_16_bits(0x1A11), Characteristic.Properties.WRITE
                             | Characteristic.Properties.WRITE_WITHOUT_RESPONSE, Attribute.WRITEABLE,
                             CharacteristicValue(write=self._written))
        return [Service(UUID.from_16_bits(0x1A10), [self.weight, cmd])]

    def advert(self):
        return super().advert() + [
            (AdvertisingData.INCOMPLETE_LIST_OF_16_BIT_SERVICE_CLASS_UUIDS, struct.pack('<H', 0x1A10)),
            (AdvertisingData.MANUFACTURER_SPECIFIC_DATA, struct.pack('<HBB', 0x1A10, 1, 2))]

    def _written(self, connection, value):
        if value == self.TARE:
            self.zero, self.changed = self.grams, time.monotonic()

    def put(self, grams):
        if grams != self.grams:
            self.grams, self.changed = grams, time.monotonic()

    async def on(self):
        self.zero = 0
        await super().on()
        self.task = asyncio.ensure_future(self._weigh())

    async def off(self):
        self.task.cancel()
        await super().off()

    async def _weigh(self):
        while True:
            await asyncio.sleep(0.25)
            if self.link:
                settled = time.monotonic() - self.changed > 1.5
                f = bytes([0x55, 0xAA, 0x10 if settled else 0x14, 0, 4]) \
                    + struct.pack('>i', round(self.grams - self.zero))
                await self.device.notify_subscribers(self.weight, f + bytes([sum(f) & 0xff]))


def world():
    with urllib.request.urlopen('http://127.0.0.1:%s/state' % WORLD, timeout=5) as r:
        return json.load(r)


def paired():
    out = dict(CAMERA)
    try:
        with open(PAIR) as f:
            for line in f:
                k, _, v = line.strip().partition('=')
                if k in out and len(v) == 17:
                    out[k] = v
    except OSError:
        pass
    return out


async def main():
    air = Air()
    transport = await open_unix_client_transport(os.path.join(RUN, 'system-bt.sock'))
    Chip('M1D', host_source=transport.source, host_sink=transport.sink, link=air, public_address=CHIP)
    log('chip on')
    # (the cameras have the printer's power: what pairs them is that they
    # have been on as long)
    boot = time.monotonic()
    addresses = paired()
    things, switched, scale = {}, set(), None
    while True:
        try:
            with open(os.path.join(RUN, 'system.json')) as f:
                want = json.load(f)
        except (OSError, ValueError):
            want = None
        if want is not None:
            for k in ('cam1', 'cam2'):
                there = bool(want.get('x' + k, True))
                if there and k not in things:
                    things[k] = Camera(air, k, addresses[k], time.monotonic() if k in switched else boot)
                    await things[k].on()
                elif not there and k in things:
                    await things.pop(k).off()
                if not there:
                    switched.add(k)
            grams = want.get('scale')
            if grams is None and scale:
                await scale.off()
                scale = None
            elif grams is not None:
                if not scale:
                    scale = Scale(air)
                    await scale.on()
                scale.put(grams)
        try:
            await asyncio.wait_for(asyncio.shield(transport.source.terminated), 1)
            return
        except asyncio.TimeoutError:
            pass


logging.basicConfig(level=os.environ.get('LOG', 'ERROR'))
asyncio.run(main())
