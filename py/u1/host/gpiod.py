# Kiln simulator: a stand-in for the libgpiod 1.x Python bindings on the
# U1's host. Lines remember their value, one line per chip and offset
# however many times it is opened; level() reads one (spidev.py: the
# RFID readers' coils on gpiochip1).

LINE_REQ_DIR_AS_IS = 1
LINE_REQ_DIR_IN = 2
LINE_REQ_DIR_OUT = 3
LINE_REQ_EV_FALLING_EDGE = 4
LINE_REQ_EV_RISING_EDGE = 5
LINE_REQ_EV_BOTH_EDGES = 6

_lines = {}


def level(chip, offset):
    """A line's level now (0 for one never set)"""
    line = _lines.get((chip, offset))
    return line.value if line is not None else 0


class Line:
    def __init__(self, chip, offset):
        self.chip, self._offset, self.value = chip, offset, 0

    def offset(self):
        return self._offset

    def request(self, consumer="", type=LINE_REQ_DIR_AS_IS, flags=0,
                default_val=0, default_vals=None):
        self.value = default_val

    def release(self):
        pass

    def set_value(self, v):
        self.value = int(v)

    def get_value(self):
        return self.value


class Chip:
    def __init__(self, name, *args):
        # by name or path (Snapmaker's reader: gpiochip1; lanetag-klipper:
        # /dev/gpiochip1), the same lines either way
        self.name = str(name).rsplit('/', 1)[-1]

    def get_line(self, offset):
        key = (self.name, offset)
        if key not in _lines:
            _lines[key] = Line(self, offset)
        return _lines[key]

    def close(self):
        pass
