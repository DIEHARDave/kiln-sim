# Kiln simulator: Pyodide has no pwd module; Snapmaker\x27s klippy looks up
# its user (klippy.py, the config\x27s permissions). One user, lava.
import collections

struct_passwd = collections.namedtuple(
    "struct_passwd", "pw_name pw_passwd pw_uid pw_gid pw_gecos pw_dir pw_shell")
_LAVA = struct_passwd("lava", "x", 1000, 1000, "lava", "/home/lava", "/bin/sh")


def getpwuid(uid):
    return _LAVA


def getpwnam(name):
    return _LAVA._replace(pw_name=name)


def getpwall():
    return [_LAVA]
