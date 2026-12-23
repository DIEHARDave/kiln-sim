# Kiln simulator: a stand-in for the libgpiod 1.x Python bindings on the
# U1's host. Lines remember their value; nothing is wired to them yet.

LINE_REQ_DIR_AS_IS = 1
LINE_REQ_DIR_IN = 2
LINE_REQ_DIR_OUT = 3
LINE_REQ_EV_FALLING_EDGE = 4
LINE_REQ_EV_RISING_EDGE = 5
LINE_REQ_EV_BOTH_EDGES = 6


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
        self.name, self.lines = name, {}

    def get_line(self, offset):
        return self.lines.setdefault(offset, Line(self, offset))

    def close(self):
        pass
