# Kiln simulator, klippy in the VM: the page's "js" for spidev.py. The tags
# on the U1's spools are the board link's (u1link.py --control-port, the
# Peripherals card's controls): asked for over the VM's network and kept for
# a second, as the chips look at a field many times a second. Without the
# controls (/oem/sim/controls missing) there is no "js": no cards.
import json
import sys
import threading
import time
import types
import urllib.request

try:
    with open('/oem/sim/controls') as f:
        _URL = f.read().strip()
except OSError:
    _URL = ''
if not _URL:
    raise ImportError("no tag controls in this VM")

_ffi = types.ModuleType('pyodide.ffi')
_ffi.to_js = lambda x, **kw: x
_pyodide = types.ModuleType('pyodide')
_pyodide.ffi = _ffi
sys.modules.setdefault('pyodide', _pyodide)
sys.modules.setdefault('pyodide.ffi', _ffi)


class _List(list):
    def to_py(self):
        return self


class _Tag:
    def __init__(self, t):
        self.id, self.kind = t['id'], t['kind']
        self.uid, self.memory = _List(t['uid']), _List(t['memory'])


class _Rfid:
    KEEP = 1.0

    def __init__(self):
        self.lock = threading.Lock()
        self.tags, self.at = [], None

    def _ask(self, path, data=None):
        req = urllib.request.Request(_URL + path, data=data)
        with urllib.request.urlopen(req, timeout=2.0) as r:
            return json.loads(r.read())

    def tag(self, ch):
        with self.lock:
            now = time.monotonic()
            if self.at is None or now - self.at > self.KEEP:
                try:
                    self.tags = [_Tag(t) if t else None for t in self._ask('/tags')]
                except (OSError, ValueError, KeyError):
                    pass        # the ones known stay
                self.at = time.monotonic()
            return self.tags[ch] if 0 <= ch < len(self.tags) else None

    def write(self, ch, block, data):
        try:
            self._ask('/tag-write', json.dumps(
                {'lane': ch, 'block': block, 'data': list(data)}).encode())
        except (OSError, ValueError):
            pass


kilnU1Rfid = _Rfid()
