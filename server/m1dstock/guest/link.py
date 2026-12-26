#!/usr/bin/python3
# What is around the emulated printer, out of its sight in two network
# namespaces of the VM:
#  - `air`: the Wi-Fi access point (the second mac80211_hwsim radio, the
#    printer has the first), bridged to the emulated LAN, and that network's
#    router: 192.168.7.1, with nothing behind it (INTERNET=1: QEMU's)
#  - `kiln`: the host. The printer's 127.0.0.1:7125 is the host's emulated
#    Moonraker; the host reaches the printer's ssh and web page, and for
#    klippy and Moonraker there its D-Bus and Sovol's camera service.
import ctypes, os, select, socket, struct, subprocess, threading, time

libc = ctypes.CDLL(None, use_errno=True)
MOONRAKER = ('10.0.2.2', int(open('/run/kiln/sim/moonraker').read()))
AP = '''network={
    ssid="Kiln"
    mode=2
    frequency=2437
    key_mgmt=WPA-PSK
    proto=RSN
    pairwise=CCMP
    psk="kilnkiln"
}
'''


def sh(cmd):
    return subprocess.run(cmd, shell=True, check=False, capture_output=True, text=True).stdout


def nic(mac):
    for n in os.listdir('/sys/class/net'):
        try:
            if open('/sys/class/net/%s/address' % n).read().strip() == mac:
                return n
        except OSError:
            pass


def phy_to_netns(phy, ns):
    # iw phy PHY set netns name NS (the printer has no iw)
    def attr(t, data):
        d = struct.pack('<HH', 4 + len(data), t) + data
        return d + b'\0' * (-len(d) % 4)
    s = socket.socket(socket.AF_NETLINK, socket.SOCK_RAW, 16)   # NETLINK_GENERIC
    s.bind((0, 0))

    def call(family, cmd, ver, attrs):
        body = struct.pack('<BBH', cmd, ver, 0) + attrs
        s.send(struct.pack('<IHHII', 16 + len(body), family, 5, 1, 0) + body)
        return s.recv(65536)
    r = call(16, 3, 1, attr(2, b'nl80211\0'))                   # CTRL_CMD_GETFAMILY
    at, family = 20, None
    while at + 4 <= len(r):
        n, t = struct.unpack_from('<HH', r, at)
        if n < 4:
            break
        if t == 1:
            family = struct.unpack_from('<H', r, at + 4)[0]
        at += (n + 3) & ~3
    index = int(open('/sys/class/ieee80211/%s/index' % phy).read())
    fd = os.open('/run/netns/' + ns, os.O_RDONLY)
    # NL80211_CMD_SET_WIPHY_NETNS; ATTR_WIPHY, ATTR_NETNS_FD
    r = call(family, 49, 0, attr(1, struct.pack('<I', index)) + attr(219, struct.pack('<I', fd)))
    os.close(fd)
    err = struct.unpack_from('<i', r, 16)[0]
    if err:
        print("link: %s to %s: error %d" % (phy, ns, err), flush=True)


def enter(ns):
    # this thread's network
    fd = os.open('/run/netns/' + ns if ns else '/proc/1/ns/net', os.O_RDONLY)
    if libc.setns(fd, 0x40000000):
        raise OSError(ctypes.get_errno(), 'setns ' + str(ns))
    os.close(fd)


def pipe(a, b):
    other = {a: b, b: a}
    open_ = [a, b]
    try:
        while open_:
            for s in select.select(open_, [], [])[0]:
                d = s.recv(65536)
                if d:
                    other[s].sendall(d)
                else:
                    open_.remove(s)
                    other[s].shutdown(socket.SHUT_WR)
    except OSError:
        pass
    a.close()
    b.close()


def forward(ns_in, listen, ns_out, to):
    def connect(c):
        try:
            enter(ns_out)
            if isinstance(to, str):
                # D-Bus asks the socket who it is: the user klippy runs as
                # (setresuid by its number is this thread's alone)
                if to.startswith('/run/dbus'):
                    libc.syscall(147, -1, 1000, -1)
                s = socket.socket(socket.AF_UNIX)
                s.connect(to)
            else:
                s = socket.create_connection(to, 10)
                s.settimeout(None)
                s.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        except OSError:
            return c.close()
        pipe(c, s)

    def serve():
        enter(ns_in)
        l = socket.socket()
        l.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        l.bind(listen)
        l.listen(64)
        while True:
            c, _ = l.accept()
            threading.Thread(target=connect, args=(c,), daemon=True).start()
    threading.Thread(target=serve, daemon=True).start()


def access_point():
    n = nic('52:54:00:4b:00:02')
    phys = sorted(os.listdir('/sys/class/ieee80211')) if os.path.isdir('/sys/class/ieee80211') else []
    if not n or len(phys) < 2:
        print("link: no access point (%s, %s)" % (n, phys), flush=True)
        return
    sh('ip netns add air')
    phy_to_netns(phys[1], 'air')
    sh('ip link set %s netns air' % n)
    with open('/run/kiln/air.conf', 'w') as f:
        f.write(AP)
    x = 'ip netns exec air '
    w = sh(x + 'ls /sys/class/net').split()
    w = [i for i in w if i.startswith('wlan')][0]
    sh('ip netns exec air sh -c "ip link add br0 type bridge; ip link set %s up; ip link set %s master br0;'
       ' ip link set br0 up; ip link set %s up"' % (n, n, w))
    subprocess.Popen(['ip', 'netns', 'exec', 'air', '/sbin/wpa_supplicant', '-i', w, '-b', 'br0', '-D', 'nl80211',
                      '-c', '/run/kiln/air.conf'], stdout=open('/run/kiln/air.log', 'w'), stderr=subprocess.STDOUT)
    # (only an access point can join a bridge, which it is a moment later)
    for _ in range(100):
        if subprocess.call((x + 'ip link set %s master br0' % w).split(), stderr=subprocess.DEVNULL) == 0:
            break
        time.sleep(0.2)
    if not os.path.exists('/run/kiln/sim/internet'):
        sh(x + 'ip addr add 192.168.7.1/24 dev br0')
        threading.Thread(target=router, daemon=True).start()


def router():
    # a home router's DHCP server
    enter('air')
    me = socket.inet_aton('192.168.7.1')
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    s.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
    s.setsockopt(socket.SOL_SOCKET, socket.SO_BINDTODEVICE, b'br0')
    s.bind(('0.0.0.0', 67))
    leases = {}
    while True:
        d = s.recv(2048)
        if len(d) < 241 or d[0] != 1 or d[236:240] != b'\x63\x82\x53\x63':
            continue
        opt, at = {}, 240
        while at + 1 < len(d) and d[at] != 255:
            if d[at] == 0:
                at += 1
                continue
            opt[d[at]] = d[at + 2:at + 2 + d[at + 1]]
            at += 2 + d[at + 1]
        if opt.get(53) not in (b'\x01', b'\x03') or opt.get(54, me) != me:
            continue
        ip = socket.inet_aton('192.168.7.%d' % leases.setdefault(d[28:34], 15 + len(leases) % 200))
        asked = opt.get(50, d[12:16])
        kind = 2 if opt[53] == b'\x01' else 5 if asked == ip else 6
        out = b'\x02' + d[1:4] + d[4:8] + bytes(2) + b'\x80\x00' + (d[12:16] if kind == 5 else bytes(4)) \
            + (ip if kind != 6 else bytes(4)) + me + bytes(4) + d[28:44] + bytes(192) + d[236:240] \
            + bytes((53, 1, kind, 54, 4)) + me
        if kind != 6:
            out += b'\x33\x04' + struct.pack('>I', 86400) + b'\x01\x04\xff\xff\xff\x00\x03\x04' + me \
                + b'\x06\x04' + me
        s.sendto(out + b'\xff', ('255.255.255.255', 68))


n = nic('52:54:00:4b:00:01')
sh('ip netns add kiln')
sh('ip link set %s netns kiln' % n)
sh('ip netns exec kiln sh -c "ip link set lo up; ip addr add 10.0.2.15/24 dev %s; ip link set %s up"' % (n, n))
forward(None, ('127.0.0.1', 7125), 'kiln', MOONRAKER)
for p in (22, 80):
    forward('kiln', ('0.0.0.0', p), None, ('127.0.0.1', p))
for p, path in ((7101, '/run/dbus/system_bus_socket'), (7102, '/tmp/ble_host.sock')):
    forward('kiln', ('0.0.0.0', p), None, path)
try:
    access_point()
except Exception as e:      # (the printer still runs without Wi-Fi)
    print("link: access point: %r" % (e,), flush=True)
s = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)
s.sendto(b'READY=1', os.environ['NOTIFY_SOCKET'].replace('@', '\0', 1))
while True:
    time.sleep(3600)
