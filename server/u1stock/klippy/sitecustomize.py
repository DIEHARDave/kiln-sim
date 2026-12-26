# Kiln simulator, klippy in the VM (U1S_KLIPPY=1): klippy's RFID chips.
# The VM has no SPI bus 2 or gpiochip1, so klippy (only klippy) finds the
# sim's stand-ins for py-spidev and gpiod first (/oem/sim/py: the two FM175xx
# readers as py/u1/host has them, and js.py, the cards in their fields from
# the Peripherals card's controls on the host).
import sys

try:
    with open('/proc/self/cmdline', 'rb') as f:
        if b'klippy.py' in f.read():
            sys.path.insert(0, '/oem/sim/py')
except OSError:
    pass
