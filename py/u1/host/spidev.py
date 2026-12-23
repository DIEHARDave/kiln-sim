# Kiln simulator: a stand-in for py-spidev on the U1's host.
#
# Snapmaker's fm175xx_reader drives the head RFID readers (FM175xx) over
# the host's SPI. No reader is modeled yet: register reads answer 0, so
# the reader finds no card. A tag model (as the PN532 one) comes later.


class SpiDev:
    def __init__(self, bus=None, dev=None):
        self.mode = 0
        self.max_speed_hz = 0
        self.bits_per_word = 8
        if bus is not None:
            self.open(bus, dev)

    def open(self, bus, dev):
        self.bus, self.dev = bus, dev

    def close(self):
        pass

    def xfer2(self, data, *args):
        return [0] * len(data)

    xfer = xfer2

    def writebytes(self, data):
        pass

    def readbytes(self, n):
        return [0] * n
