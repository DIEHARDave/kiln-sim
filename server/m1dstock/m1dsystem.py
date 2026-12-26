#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
# Kiln simulator: the Sovol M1D's own system (Debian 11, its kernel's
# version and configuration, its services) in a VM next to the emulated
# boards, for what m1drun.sh's namespace can't give: a kernel with USB,
# udev, systemd, Wi-Fi and Bluetooth.
#
# klippy and Moonraker stay on this machine (they run in step with the
# boards); the VM shares their /home/sovol, and its klipper and moonraker
# units start and stop them here (guest/ctl). The rest of the printer's
# services run in the VM.
#
# usage: m1dsystem.py RUN_DIR CONTROL_PORT   (m1drun.sh system start)
# env:   KILN_M1D_SYSTEM (make-disk.sh's OUT_DIR), KILN_M1D_IMAGE (the kernel),
#        KILN_M1D_HOME (the shared /home/sovol), KILN_M1D_QEMU64,
#        KILN_M1D_RADIO (the Python with Bumble; none: no Bluetooth),
#        KILN_M1D_PAIR (the printer's ble_pair.txt),
#        MOONRAKER_PORT, CAMERA_PORT, WORLD_PORT, SSH_PORT, HTTP_PORT,
#        INTERNET=1 (its Wi-Fi and Ethernet reach the internet. Not by
#        default: Sovol's programs register the printer at their servers)
#
# CONTROL_PORT: GET /system; POST /system takes
#   {"ethernet": true}         the USB Ethernet adapter (RTL8153B) plugged in
#   {"cable": false}           its network cable
#   {"stick": "NAME" or null}  a USB stick with the files of RUN_DIR/sticks/NAME
#                              (written back there when it's pulled out)
#   {"webcam": false}, {"nozzlecam": false}    a camera's plug
#   {"xcam1": false}, {"xcam2": false}         a toolhead camera's power
#   {"scale": 1011 or null}    a Bluetooth scale nearby, with grams on it
import http.server, json, os, shutil, signal, socket, struct, subprocess, sys, threading, time, urllib.request

RUN = os.path.realpath(sys.argv[1])
PORT = int(sys.argv[2])
E = os.environ.get
SYSTEM, IMAGE, HOME = E('KILN_M1D_SYSTEM'), E('KILN_M1D_IMAGE'), E('KILN_M1D_HOME')
HERE = os.path.dirname(os.path.realpath(__file__))
KEEP = os.path.join(RUN, 'system.json')
STICKS, CAMS = os.path.join(RUN, 'sticks'), os.path.join(RUN, 'cams')
SDA1 = os.path.join(HOME, 'printer_data/gcodes/sda1')
SECTOR, PART = 512, 2048        # the stick's one partition starts at 1 MiB


class Qmp:
    def __init__(self, path):
        self.s = socket.socket(socket.AF_UNIX)
        for _ in range(100):
            try:
                self.s.connect(path)
                break
            except OSError:
                time.sleep(0.1)
        self.f = self.s.makefile('rw')
        self.lock = threading.Lock()
        self.gone = set()
        self.f.readline()
        self('qmp_capabilities')

    def __call__(self, cmd, **args):
        with self.lock:
            self.f.write(json.dumps({'execute': cmd, 'arguments': args}) + '\n')
            self.f.flush()
            while True:
                r = json.loads(self.f.readline())
                if r.get('event') == 'DEVICE_DELETED':
                    self.gone.add(r['data'].get('device'))
                if 'error' in r:
                    raise ValueError(r['error']['desc'])
                if 'return' in r:
                    return r['return']

    def unplug(self, dev):
        self.gone.discard(dev)
        self('device_del', id=dev)
        for _ in range(100):
            self('query-status')
            if dev in self.gone:
                return
            time.sleep(0.05)


class System:
    def __init__(self):
        self.state = {'ethernet': False, 'cable': True, 'stick': None, 'webcam': True, 'nozzlecam': True,
                      'xcam1': True, 'xcam2': True, 'scale': None}
        try:
            with open(KEEP) as f:
                self.state.update({k: v for k, v in json.load(f).items() if k in self.state})
        except (OSError, ValueError):
            pass
        self.lock = threading.Lock()
        for d in ('webcam', 'nozzlecam'):
            shutil.rmtree(os.path.join(CAMS, d), ignore_errors=True)
            os.makedirs(os.path.join(CAMS, d))
        os.makedirs(STICKS, exist_ok=True)
        self.save()

    def save(self):
        with open(KEEP + '.new', 'w') as f:
            json.dump(self.state, f)
        os.replace(KEEP + '.new', KEEP)

    def start(self):
        for n in ('qmp', 'ctl', 'console', 'bt', 'touch'):
            try:
                os.unlink(os.path.join(RUN, 'system-%s.sock' % n))
            except OSError:
                pass

        def sock(n):
            return 'socket,id=%s,path=%s,server=on,wait=off' % (n, os.path.join(RUN, 'system-%s.sock' % n))
        # Sovol's programs have the touchscreen, unless the internet is there
        # for them to register the printer
        self.screen = E('INTERNET') != '1' and os.path.isdir(E('KILN_M1D_SCREEN_HW', ''))
        guest = os.path.join(RUN, 'system-guest')
        fb = os.path.join(RUN, 'screen/fb0')
        if self.screen:
            with open(fb, 'wb') as f:
                f.truncate(4 << 20)
            shutil.copytree(E('KILN_M1D_SCREEN_HW'), os.path.join(guest, 'screen'))
            for f in ('devices', 'sys_info'):
                shutil.copy(os.path.join(RUN, 'screen', f), os.path.join(guest, 'screen'))
        else:   # their part of the network: an address for wlan0
            os.makedirs(os.path.join(guest, 'network'))
            with open(os.path.join(guest, 'network/wlan0.network'), 'w') as f:
                f.write('[Match]\nName=wlan0\n[Network]\nDHCP=yes\n')
        self.inside = [free_port() for _ in range(2)]
        internet = E('INTERNET') == '1'
        if internet:
            open(os.path.join(guest, 'internet'), 'w').close()
        with open(os.path.join(RUN, 'system-guest/moonraker'), 'w') as f:
            f.write(E('MOONRAKER_PORT', '7125'))
        args = [
            E('KILN_M1D_QEMU64'), '-M', 'virt,highmem=off', '-cpu', 'cortex-a53', '-smp', '4', '-m', '1024',
            '-accel', 'tcg,thread=multi,tb-size=512', '-nodefaults', '-display', 'none', '-no-reboot',
            '-kernel', IMAGE, '-initrd', os.path.join(SYSTEM, 'initrd.gz'),
            '-append', 'console=ttyAMA0 console=ttyS0,115200 rdinit=/init net.ifnames=0 kiln.time=%d'
                       ' mac80211_hwsim.radios=2%s'
                       % (time.time(), '' if self.screen else
                          ' systemd.mask=sovol_app.service systemd.mask=sovol_ui.service'),
            '-serial', 'file:' + os.path.join(RUN, 'system-boot.log'),
            '-qmp', 'unix:%s,server=on,wait=off' % os.path.join(RUN, 'system-qmp.sock'),
            '-drive', 'if=none,id=disk,format=raw,file=' + os.path.join(SYSTEM, 'disk.img'),
            '-device', 'virtio-blk-device,drive=disk',
            '-device', 'virtio-rng-device',
            # the console (ttyS0) and the Bluetooth chip's UART (ttyS1)
            '-chardev', sock('console') + ',logfile=' + os.path.join(RUN, 'system-console.log'),
            '-device', 'pci-serial,chardev=console,addr=1',
            '-chardev', sock('bt'), '-device', 'pci-serial,chardev=bt,addr=2',
            '-device', 'virtio-serial-device', '-chardev', sock('ctl'),
            '-device', 'virtserialport,chardev=ctl,name=kiln.ctl',
            '-fsdev', 'local,id=home,path=%s,security_model=none,multidevs=remap' % HOME,
            '-device', 'virtio-9p-device,fsdev=home,mount_tag=home',
            '-fsdev', 'local,id=kiln,path=%s,security_model=none,readonly=on' % os.path.join(RUN, 'system-guest'),
            '-device', 'virtio-9p-device,fsdev=kiln,mount_tag=kiln',
            # the host, and the emulated LAN (the access point's and the
            # Ethernet adapter's)
            '-netdev', 'user,id=host,net=10.0.2.0/24,hostfwd=tcp:0.0.0.0:%s-10.0.2.15:22,hostfwd=tcp:0.0.0.0:%s-10.0.2.15:80,'
                       'hostfwd=tcp:127.0.0.1:%d-10.0.2.15:7101,hostfwd=tcp:127.0.0.1:%d-10.0.2.15:7102'
                       % (E('SSH_PORT', '7122'), E('HTTP_PORT', '7180'), *self.inside),
            '-device', 'virtio-net-device,netdev=host,mac=52:54:00:4b:00:01',
            *(['-netdev', 'user,id=lan,net=192.168.7.0/24,hostname=SPI-XI',
               '-netdev', 'hubport,id=lanport,hubid=1,netdev=lan'] if internet else []),
            '-netdev', 'hubport,id=air,hubid=1',
            '-device', 'virtio-net-device,netdev=air,mac=52:54:00:4b:00:02',
            '-netdev', 'hubport,id=wire,hubid=1',
            # the touchscreen: its picture's memory and the touches
            *(['-object', 'memory-backend-file,id=fb,share=on,size=4M,mem-path=' + fb,
               '-device', 'ivshmem-plain,memdev=fb,addr=6',
               '-chardev', sock('touch'), '-device', 'virtserialport,chardev=touch,name=kiln.touch']
              if self.screen else []),
            # USB: EHCI with OHCI companions, as the H616's
            '-device', 'ich9-usb-ehci1,id=ehci,addr=3.7,multifunction=on',
            '-device', 'pci-ohci,masterbus=ehci.0,firstport=0,num-ports=3,addr=3.0,multifunction=on',
            '-device', 'pci-ohci,masterbus=ehci.0,firstport=3,num-ports=3,addr=3.1',
            # the bridge board's USB (kiln_native.py --usb-doors): can0, or
            # its boot loader's serial port
            '-chardev', 'socket,id=can0,path=%s,reconnect-ms=1000' % os.path.join(RUN, 'can0.sock'),
            '-device', 'usb-m1d-can,id=bridge,bus=ehci.0,port=3,chardev=can0',
            '-chardev', 'socket,id=boot,path=%s,reconnect-ms=1000' % os.path.join(RUN, 'boot.sock'),
            '-device', 'usb-m1d-boot,id=bridgeboot,bus=ehci.0,port=6,chardev=boot',
        ]
        self.p = subprocess.Popen(args, stdin=subprocess.DEVNULL)
        self.qmp = Qmp(os.path.join(RUN, 'system-qmp.sock'))
        threading.Thread(target=self.ctl, daemon=True).start()
        threading.Thread(target=self.pictures, daemon=True).start()
        os.makedirs(os.path.join(RUN, 'dbus'), exist_ok=True)
        for path, port in zip(('dbus/system_bus_socket', 'ble_host.sock'), self.inside):
            threading.Thread(target=door, args=(os.path.join(RUN, path), port), daemon=True).start()
        self.radio = None
        if os.path.exists(E('KILN_M1D_RADIO', '')):
            self.radio = subprocess.Popen([E('KILN_M1D_RADIO'), os.path.join(HERE, 'm1dradio.py'), RUN,
                                           E('KILN_M1D_PAIR', ''), E('WORLD_PORT', '7184')], stdin=subprocess.DEVNULL)
        for k in ('webcam', 'nozzlecam', 'ethernet', 'stick'):
            if self.state[k]:
                try:
                    self.plug(k, self.state[k])
                except (ValueError, OSError) as e:
                    print("m1dsystem: %s: %s" % (k, e), flush=True)
                    self.state[k] = None if k == 'stick' else False

    # the plugs
    def plug(self, k, v):
        q = self.qmp
        if k == 'ethernet':
            q('device_add', driver='usb-rtl8153b', id='nic', bus='ehci.0', port='4', netdev='wire',
              mac='00:e0:4c:68:4b:01')
            q('set_link', name='nic', up=self.state['cable'])
        elif k in ('webcam', 'nozzlecam'):
            q('device_add', driver='usb-m1d-webcam' if k == 'webcam' else 'usb-m1d-nozzle', id=k,
              bus='ehci.0', port='1' if k == 'webcam' else '2', frames=os.path.join(CAMS, k))
        elif k == 'stick':
            self.stick_in(v)

    def unplug(self, k):
        if k == 'stick':
            return self.stick_out()
        self.qmp.unplug('nic' if k == 'ethernet' else k)

    def stick_in(self, name):
        src = os.path.join(STICKS, name)
        if os.path.basename(name) != name or not os.path.isdir(src):
            raise ValueError("no stick %s in %s" % (name, STICKS))
        img = os.path.join(RUN, 'stick.img')
        used = sum(os.path.getsize(os.path.join(d, f)) for d, _, fs in os.walk(src) for f in fs)
        sectors = max(262144, (used * 2 // SECTOR + 131072) & ~2047)
        with open(img, 'wb') as f:
            f.truncate((PART + sectors) * SECTOR)
            f.seek(446)
            f.write(struct.pack('<B3sB3sII', 0, b'\xfe\xff\xff', 0x0c, b'\xfe\xff\xff', PART, sectors))
            f.seek(510)
            f.write(b'\x55\xaa')
        vol = '%s@@%d' % (img, PART * SECTOR)
        subprocess.run(['mformat', '-i', vol, '-F', '-T', str(sectors), '-h', '255', '-s', '63', '-v', 'KILN', '::'],
                       check=True)
        for f in sorted(os.listdir(src)):
            subprocess.run(['mcopy', '-Q', '-s', '-i', vol, os.path.join(src, f), '::'], check=True)
        # klippy and Moonraker are out here, where the VM's mount isn't
        shutil.rmtree(SDA1, ignore_errors=True)
        shutil.copytree(src, SDA1)
        self.qmp('blockdev-add', driver='raw', **{'node-name': 'stick0'}, file={'driver': 'file', 'filename': img})
        self.qmp('device_add', driver='usb-storage', id='stick', bus='ehci.0', port='5', drive='stick0',
                 removable=True, serial='KILN0001')

    def stick_out(self):
        self.qmp.unplug('stick')
        for _ in range(50):
            try:
                self.qmp('blockdev-del', **{'node-name': 'stick0'})
                break
            except ValueError:
                time.sleep(0.1)
        shutil.rmtree(SDA1, ignore_errors=True)
        dst = os.path.join(STICKS, self.state['stick'])
        new = dst + '.new'
        shutil.rmtree(new, ignore_errors=True)
        os.makedirs(new)
        vol = '%s@@%d' % (os.path.join(RUN, 'stick.img'), PART * SECTOR)
        names = subprocess.run(['mdir', '-b', '-i', vol, '::'], capture_output=True, text=True).stdout.split('\n')
        r = 0
        for n in filter(None, names):
            r |= subprocess.run(['mcopy', '-Q', '-s', '-m', '-n', '-i', vol, n.rstrip('/'), new]).returncode
        if r == 0:
            shutil.rmtree(dst)
            os.rename(new, dst)
        else:
            print("m1dsystem: the stick doesn't read back: its files stay as they were", flush=True)

    def set(self, msg):
        with self.lock:
            for k, v in msg.items():
                if k not in self.state:
                    raise ValueError("not a part: %s" % k)
                if k == 'stick':
                    v = v or None
                elif k == 'scale':
                    v = None if v is None or v is False else float(v)
                else:
                    v = bool(v)
                if v == self.state[k]:
                    continue
                if k == 'cable':
                    if self.state['ethernet']:
                        self.qmp('set_link', name='nic', up=v)
                elif k not in ('xcam1', 'xcam2', 'scale'):     # (those: m1dradio.py's)
                    if self.state[k]:
                        self.unplug(k)
                        self.state[k] = None if k == 'stick' else False
                    if v:
                        self.plug(k, v)
                self.state[k] = v
                self.save()

    # the guest's "start klipper"
    def ctl(self):
        s = socket.socket(socket.AF_UNIX)
        s.connect(os.path.join(RUN, 'system-ctl.sock'))
        n = 0
        for line in s.makefile('r'):
            w = line.split()
            rc = 1
            if len(w) == 2 and w[1] in ('klipper', 'moonraker') and w[0] in ('start', 'stop', 'is-active'):
                # (a boot starts what runs already)
                rc = self.ask('is-active', w[1])
                if w[0] != 'is-active' and (rc == 0) != (w[0] == 'start'):
                    rc = self.ask(w[0], w[1])
                elif w[0] == 'stop':
                    rc = 0
            n += 1
            s.sendall(b'%d\n' % rc)

    def ask(self, verb, unit):
        ident = 'sys%d.%d' % (os.getpid(), time.monotonic_ns())
        answer = os.path.join(RUN, 'ctl.' + ident)
        try:
            fd = os.open(os.path.join(RUN, 'ctl'), os.O_WRONLY | os.O_NONBLOCK)
        except OSError:
            return 1
        os.write(fd, ('%s %s %s\n' % (ident, verb, unit)).encode())
        os.close(fd)
        for _ in range(600):
            if os.path.exists(answer):
                with open(answer) as f:
                    rc = int(f.read() or 0)
                os.unlink(answer)
                return rc
            time.sleep(0.1)
        return 1

    # the cameras' pictures, while a program in the VM looks
    def pictures(self):
        import cv2, numpy
        import m1dwebcam
        def fetch(port, path):
            return urllib.request.urlopen('http://127.0.0.1:%s%s' % (port, path), timeout=5).read()
        while True:
            t = time.monotonic()
            busy = False
            for k in ('webcam', 'nozzlecam'):
                try:
                    with open(os.path.join(CAMS, k, 'want')) as f:
                        w, h = (int(v) for v in f.read().split('x'))
                except (OSError, ValueError):
                    continue
                busy = True
                try:
                    if k == 'webcam':
                        img = m1dwebcam.draw(json.loads(fetch(E('WORLD_PORT', '7184'), '/state')), w, h)
                    else:
                        img = cv2.imdecode(numpy.frombuffer(fetch(E('CAMERA_PORT', '7186'), '/nozzle.jpg'),
                                                            numpy.uint8), cv2.IMREAD_COLOR)
                        img = cv2.resize(img, (w, h))
                    out = os.path.join(CAMS, k, '%dx%d.jpg' % (w, h))
                    with open(out + '.new', 'wb') as f:
                        f.write(cv2.imencode('.jpg', img, [cv2.IMWRITE_JPEG_QUALITY, 85])[1].tobytes())
                    os.replace(out + '.new', out)
                except Exception as e:
                    print("m1dsystem: %s: %r" % (k, e), flush=True)
                    time.sleep(1)
            time.sleep(max(0.01, (0.1 if busy else 0.3) - (time.monotonic() - t)))


def free_port():
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


def door(path, port):
    # a Unix socket of the VM's, here
    try:
        os.unlink(path)
    except OSError:
        pass
    l = socket.socket(socket.AF_UNIX)
    l.bind(path)
    l.listen(16)

    def one(a, b):
        try:
            while True:
                d = a.recv(65536)
                if not d:
                    break
                b.sendall(d)
        except OSError:
            pass
        try:
            b.shutdown(socket.SHUT_WR)
        except OSError:
            pass
    while True:
        c, _ = l.accept()
        try:
            s = socket.create_connection(('127.0.0.1', port), 10)
            s.settimeout(None)
        except OSError:
            c.close()
            continue
        for x in ((c, s), (s, c)):
            threading.Thread(target=one, args=x, daemon=True).start()


class Handler(http.server.BaseHTTPRequestHandler):
    def _reply(self, code, obj):
        d = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(d)))
        self.end_headers()
        self.wfile.write(d)

    def _state(self):
        return dict(system.state, sticks=sorted(d for d in os.listdir(STICKS) if not d.endswith('.new')),
                    running=system.p.poll() is None)

    def do_GET(self):
        self._reply(200, self._state()) if self.path == '/system' else self._reply(404, {'error': 'GET /system'})

    def do_POST(self):
        try:
            if self.path != '/system':
                return self._reply(404, {'error': 'POST /system'})
            system.set(json.loads(self.rfile.read(int(self.headers.get('Content-Length') or 0)) or b'{}'))
        except (ValueError, TypeError, OSError, subprocess.CalledProcessError) as e:
            return self._reply(400, {'error': str(e)})
        self._reply(200, self._state())

    def log_message(self, fmt, *args):
        pass


shutil.rmtree(os.path.join(RUN, 'system-guest'), ignore_errors=True)
shutil.copytree(os.path.join(HERE, 'guest'), os.path.join(RUN, 'system-guest'), symlinks=True)
system = System()
system.start()
server = http.server.ThreadingHTTPServer(('127.0.0.1', PORT), Handler)
threading.Thread(target=server.serve_forever, daemon=True).start()


def leave(*_):
    system.p.kill()


signal.signal(signal.SIGTERM, leave)
rc = system.p.wait()
if system.radio:
    system.radio.kill()
sys.exit(rc)
