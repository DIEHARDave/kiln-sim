# Kiln simulator: a stand-in for py-spidev on the U1's host, with the two
# RFID reader chips on it.
#
# Snapmaker's fm175xx_reader drives two FM175xx (FM17580, MFRC522-style
# registers) on the SoC's SPI bus 2: device 0 the right side's (channels 2
# and 3: extruders 2 and 3), device 1 the left side's (channels 0 and 1).
# Each chip has two antenna coils, one under each of its side's spools;
# gpiochip1 line 27 powers the upper coils (channels 0 and 2), line 24 the
# lower ones (1 and 3) (gpiod.py keeps the lines' levels).
#
# A chip here is its registers, its FIFO and its interrupt flags, and a
# card in its field answers as an ISO 14443A one: REQA/WUPA, the
# anticollision and select of each cascade level, HALT; a MIFARE Classic
# 1K (SAK 08) authenticates a sector (MFAuthent, the key checked against
# the sector's trailer) and reads and writes its blocks; an NTAG215 (SAK
# 00, a 7-byte UID) reads four pages at a time. Commands complete at once:
# the reader's loop finds them done at its first look. CRC_A as the chip's
# TxMode/RxMode registers set it: in hardware (Snapmaker's driver turns it
# on for SELECT and READ) or by the reader (lanetag-klipper's: TxMode and
# RxMode 0, the CRC in its frames, the answers' CRC checked by it).
#
# The cards are the page's (the Peripherals card's lanes): the klippy
# worker's kilnU1Rfid.tag(channel) gives the tag in a channel's field, or
# null; kilnU1Rfid.write(channel, block, bytes) keeps what a write puts on
# one. A MIFARE tag whose trailers are blank has Snapmaker's keys (derived
# from its UID, as the reader derives them): a new Snapmaker tag's.
import hashlib
import hmac

import gpiod

try:
    import js
    from pyodide.ffi import to_js
except ImportError:  # outside the page: no cards
    js = None

# registers
COMMAND, COM_IRQ, ERROR, STATUS2, FIFO_DATA, FIFO_LEVEL, WATER_LEVEL = 0x01, 0x04, 0x06, 0x08, 0x09, 0x0A, 0x0B
CONTROL, BIT_FRAMING, TX_MODE, RX_MODE, TX_CONTROL, VERSION = 0x0C, 0x0D, 0x12, 0x13, 0x14, 0x37
# commands
IDLE, TRANSCEIVE, MF_AUTHENT, SOFT_RESET = 0x00, 0x0C, 0x0E, 0x0F
# ComIrq bits
TIMER_IRQ, LO_ALERT, IDLE_IRQ, RX_IRQ, TX_IRQ = 0x01, 0x04, 0x10, 0x20, 0x40
MF_CRYPTO1_ON = 0x08

# gpiochip1: the coils' power
UPPER_COILS, LOWER_COILS = 27, 24

NTAG215_PAGES = 135
SNAPMAKER_SALT_A = b"Snapmaker_qwertyuiop[,.;]"
SNAPMAKER_SALT_B = b"Snapmaker_qwertyuiop[,.;]_1q2w3e"


def snapmaker_keys(uid, salt, kind):
    """A Snapmaker tag's 16 sector keys from its UID (fm175xx_reader's HKDF)"""
    prk = hmac.new(salt, bytes(uid[:4]), hashlib.sha256).digest()
    keys = []
    for i in range(16):
        info = ("key_%s_%d" % (kind, i)).encode()
        okm, counter = b"", 1
        while len(okm) < 6:
            okm += hmac.new(prk, info + bytes([counter]), hashlib.sha256).digest()
            counter += 1
        keys.append(list(okm[:6]))
    return keys


def crc_a(data):
    """ISO 14443-3 CRC_A, low byte first"""
    crc = 0x6363
    for b in data:
        b ^= crc & 0xFF
        b = (b ^ (b << 4)) & 0xFF
        crc = (crc >> 8) ^ (b << 8) ^ (b << 3) ^ (b >> 4)
    return [crc & 0xFF, crc >> 8]


def bcc(b):
    x = 0
    for v in b:
        x ^= v
    return x


class Card:
    """A tag in a field: its memory (the page's) and its protocol state"""

    def __init__(self, channel, tag):
        self.channel = channel
        self.id = str(tag.id)
        self.kind = str(tag.kind)
        self.uid = list(tag.uid.to_py())
        self.mem = bytearray(tag.memory.to_py())
        self.state = 'idle'
        self.sector = None          # the sector authenticated, None: none
        self.write_to = None        # a WRITE's block, its 16 bytes to come
        self.keys = None

    def trailer_keys(self, sector):
        """The sector's keys A and B: its trailer's, or Snapmaker's where
        the trailer's is blank (a dump whose key A reads as zeros too)"""
        t = self.mem[sector * 64 + 48: sector * 64 + 64]
        if self.keys is None:
            self.keys = (snapmaker_keys(self.uid, SNAPMAKER_SALT_A, 'a'),
                         snapmaker_keys(self.uid, SNAPMAKER_SALT_B, 'b'))
        a = list(t[0:6]) if any(t[0:6]) else self.keys[0][sector]
        b = list(t[10:16]) if any(t[10:16]) else self.keys[1][sector]
        return a, b

    def frame(self, data, bits):
        """A frame from the reader: (the answer, its last byte's bits; 0: all
        8), or None for no answer (the reader's timer runs out)"""
        if not data:
            return None
        ntag = self.kind == 'ntag'
        if bits == 7 and len(data) == 1 and data[0] in (0x26, 0x52):
            if self.state == 'idle' or (data[0] == 0x52 and self.state == 'halt'):
                self.state, self.sector, self.write_to = 'ready', None, None
                return ([0x44, 0x00] if ntag else [0x04, 0x00]), 0
            return None
        if self.state == 'halt' or self.state == 'idle':
            return None
        if self.write_to is not None and len(data) == 16:
            blk, self.write_to = self.write_to, None
            self.mem[blk * 16: blk * 16 + 16] = bytes(data)
            if js is not None and hasattr(js, 'kilnU1Rfid'):
                js.kilnU1Rfid.write(self.channel, blk, to_js(list(data)))
            return [0x0A], 4
        c = data[0]
        if c in (0x93, 0x95) and len(data) >= 2:
            level = 0 if c == 0x93 else 1
            part = (([0x88] + self.uid[0:3]) if level == 0 else self.uid[3:7]) if ntag else \
                (self.uid[0:4] if level == 0 else None)
            if part is None:
                return None
            if data[1] == 0x20:
                return part + [bcc(part)], 0
            if data[1] == 0x70 and list(data[2:6]) == part:
                if ntag and level == 0:
                    return [0x04], 0        # the UID goes on (cascade)
                self.state = 'active'
                return ([0x00] if ntag else [0x08]), 0
            return None
        if self.state != 'active':
            return None
        if c == 0x50:                       # HALT: no answer
            self.state = 'halt'
            return None
        if c == 0x30 and len(data) >= 2:    # READ
            blk = data[1]
            if ntag:
                return [self.mem[((blk + i // 4) % NTAG215_PAGES) * 4 + i % 4] for i in range(16)], 0
            if self.sector is None or blk // 4 != self.sector or blk >= 64:
                return None
            out = list(self.mem[blk * 16: blk * 16 + 16])
            if blk % 4 == 3:                # a trailer reads its keys as 0
                out[0:6] = [0] * 6
            return out, 0
        if c == 0xA0 and len(data) >= 2 and not ntag:   # WRITE, first half
            blk = data[1]
            if self.sector is None or blk // 4 != self.sector or blk == 0 or blk >= 64:
                return [0x00], 4            # NAK
            self.write_to = blk
            return [0x0A], 4
        return None

    def authenticate(self, data):
        if self.kind != 'm1' or self.state != 'active' or len(data) < 12:
            return False
        sector = data[1] // 4
        if sector >= 16 or list(data[8:12]) != self.uid[0:4]:
            return False
        key_a, key_b = self.trailer_keys(sector)
        if list(data[2:8]) != (key_a if data[0] == 0x60 else key_b):
            # a wrong key: the card falls back to IDLE (it answers a REQA or
            # WUPA again, as a reader trying several keys relies on)
            self.state, self.sector, self.write_to = "idle", None, None
            return False
        self.sector = sector
        return True


class Chip:
    def __init__(self, base):
        self.base = base                    # its channels: base, base + 1
        self.cards = {}
        self.reset()

    def reset(self):
        self.regs = [0] * 64
        self.regs[WATER_LEVEL] = 8
        self.fifo = []
        self.irq = 0
        self.status2 = 0
        self.last_bits = 0
        self.field = False

    def channel(self):
        if gpiod.level('gpiochip1', UPPER_COILS):
            return self.base
        if gpiod.level('gpiochip1', LOWER_COILS):
            return self.base + 1
        return None

    def card(self):
        """The card in the field now (the coil powered, the carrier on)"""
        ch = self.channel()
        if ch is None or not (self.regs[TX_CONTROL] & 0x03):
            return None
        tag = None
        if js is not None and hasattr(js, 'kilnU1Rfid'):
            tag = js.kilnU1Rfid.tag(ch)
        # JavaScript's null comes over as pyodide's jsnull, not None
        if tag is None or type(tag).__name__ in ('JsNull', 'JsUndefined'):
            self.cards.pop(ch, None)
            return None
        c = self.cards.get(ch)
        if c is None or c.id != str(tag.id):
            c = self.cards[ch] = Card(ch, tag)
        return c

    def set_field(self, on):
        if on != self.field:
            self.field = on
            # a card out of the field forgets all: idle when it comes back
            for c in self.cards.values():
                c.state, c.sector, c.write_to = 'idle', None, None
            self.status2 &= ~MF_CRYPTO1_ON

    def read(self, reg):
        if reg == FIFO_DATA:
            return self.fifo.pop(0) if self.fifo else 0
        if reg == FIFO_LEVEL:
            return len(self.fifo)
        if reg == COM_IRQ:
            low = LO_ALERT if len(self.fifo) <= self.regs[WATER_LEVEL] else 0
            return self.irq | low
        if reg == STATUS2:
            return self.status2
        if reg == ERROR:
            return 0
        if reg == CONTROL:
            return 0x10 | self.last_bits
        if reg == VERSION:
            return 0xA1                     # FM17580
        return self.regs[reg]

    def write(self, reg, v):
        if reg == FIFO_DATA:
            if len(self.fifo) < 64:
                self.fifo.append(v & 0xFF)
            return
        if reg == FIFO_LEVEL:
            if v & 0x80:
                self.fifo = []
            return
        if reg == COM_IRQ:
            if v & 0x80:
                self.irq |= v & 0x7F
            else:
                self.irq &= ~(v & 0x7F)
            return
        if reg == STATUS2:
            self.status2 = v & 0xFF
            return
        self.regs[reg] = v & 0xFF
        if reg == COMMAND:
            cmd = v & 0x0F
            if cmd == SOFT_RESET:
                self.reset()
            elif cmd == MF_AUTHENT:
                self.mf_authent()
        elif reg == BIT_FRAMING and v & 0x80 and self.regs[COMMAND] & 0x0F == TRANSCEIVE:
            self.transceive(v & 0x07)
        elif reg == TX_CONTROL:
            self.set_field(bool(v & 0x03))

    def transceive(self, bits):
        data, self.fifo = self.fifo, []
        # REQA/WUPA and the anticollision's frames carry no CRC either way
        bare = bits == 7 or (len(data) == 2 and data[0] in (0x93, 0x95) and data[1] == 0x20)
        if not bare and not self.regs[TX_MODE] & 0x80:
            # the reader's own CRC: a frame with a bad one gets no answer
            if len(data) < 3 or crc_a(data[:-2]) != list(data[-2:]):
                self.irq |= TX_IRQ | TIMER_IRQ
                return
            data = data[:-2]
        c = self.card()
        r = c.frame(data, bits) if c is not None else None
        self.irq |= TX_IRQ
        if r is None:
            self.irq |= TIMER_IRQ
            return
        out, self.last_bits = r
        out = list(out)
        # an answer with whole bytes (not ATQA, the UID's, a 4-bit ACK)
        # carries the card's CRC_A, the chip's to check or the reader's
        if not bare and self.last_bits == 0 and not self.regs[RX_MODE] & 0x80:
            out += crc_a(out)
        self.fifo = out
        self.irq |= RX_IRQ

    def mf_authent(self):
        data, self.fifo = self.fifo, []
        c = self.card()
        if c is not None and c.authenticate(data):
            self.status2 |= MF_CRYPTO1_ON
            self.irq |= IDLE_IRQ
        else:
            self.irq |= TIMER_IRQ           # the card never answers


# bus 2: device 0 the right side's chip, device 1 the left side's
CHIPS = {(2, 0): Chip(2), (2, 1): Chip(0)}


class SpiDev:
    def __init__(self, bus=None, dev=None):
        self.mode = 0
        self.max_speed_hz = 0
        self.bits_per_word = 8
        self.chip = None
        if bus is not None:
            self.open(bus, dev)

    def open(self, bus, dev):
        self.bus, self.dev = bus, dev
        self.chip = CHIPS.get((bus, dev))

    def close(self):
        self.chip = None

    def xfer2(self, data, *args):
        data = list(data)
        chip = self.chip
        if chip is None or not data:
            return [0] * len(data)
        first = data[0]
        if first & 0x80:
            # a read: each byte names the register the next byte returns
            out = [0]
            for a in data[:-1]:
                out.append(chip.read((a >> 1) & 0x3F) if a & 0x80 else 0)
            return out
        reg = (first >> 1) & 0x3F
        for v in data[1:]:
            chip.write(reg, v)
        return [0] * len(data)

    xfer = xfer2

    def writebytes(self, data):
        self.xfer2(list(data))

    def readbytes(self, n):
        return [0] * n
