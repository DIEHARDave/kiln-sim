# Kiln simulator: Pyodide has no grp module (see pwd.py). One group, lava.
import collections

struct_group = collections.namedtuple("struct_group", "gr_name gr_passwd gr_gid gr_mem")


def getgrall():
    return [struct_group("lava", "x", 1000, ["lava"])]


def getgrgid(gid):
    return getgrall()[0]


def getgrnam(name):
    return getgrall()[0]
