#!/bin/bash
# Kiln simulator: the initramfs that starts Kiln OS's U1 image on the QEMU
# virt board (u1boot.py, for a slot that holds it). The image runs as it is:
# before it starts, this puts the emulated boards' serial lines (virtio
# console ports hvc0-4) where the printer has them (/dev/ttyS6 and the
# heads' ports on the USB hub), on the devtmpfs the system keeps using,
# then hands over to the slot's own root and /sbin/init. The RFID readers'
# stand-ins (py-spidev, gpiod) come with PYTHONPATH on the command line,
# from the sim's files on oem.
# BusyBox and its libraries come out of the image.
# usage: kiln-initrd.sh <rootfs.img> <out.cpio.gz>
set -e
IMG="$(realpath "$1")"
OUT="$(realpath -m "$2")"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
unsquashfs -q -n -no-xattrs -d "$T/x" "$IMG" bin sbin lib 'usr/bin/busybox*' 'usr/lib/ld-linux*' 'usr/lib/lib*.so*' >/dev/null 2>&1 || true
R="$T/r"
mkdir -p "$R"/{bin,dev,proc,sys,mnt,lib}
# Yocto splits BusyBox: the shell in one, mount in the setuid one
BB=$(find "$T/x" -type f -name 'busybox*' ! -name '*.*' -o -type f -name busybox.nosuid | sort | tail -1)
[ -n "$BB" ] || { echo "no busybox in $IMG"; exit 1; }
cp "$BB" "$R/bin/busybox"
SU=$(find "$T/x" -type f -name busybox.suid | head -1)
[ -z "$SU" ] || cp "$SU" "$R/bin/busybox.suid"
mkdir -p "$R/usr"
ln -s lib "$R/lib64"
ln -s ../lib "$R/usr/lib"
ln -s ../lib "$R/usr/lib64"
for l in $(readelf -d "$BB" | sed -n 's/.*(NEEDED).*\[\(.*\)\]/\1/p') ld-linux-aarch64.so.1; do
    f=$(find "$T/x" -name "$l" | head -1)
    [ -n "$f" ] || { echo "no $l in $IMG"; exit 1; }
    cp -L "$f" "$R/lib/$l"
done
cat > "$R/init" <<'I'
#!/bin/busybox sh
B=/bin/busybox
M="$B mount"
[ ! -e /bin/busybox.suid ] || M="/bin/busybox.suid mount"
$M -t proc proc /proc
$M -t sysfs sysfs /sys
$M -t devtmpfs devtmpfs /dev
exec </dev/console >/dev/console 2>&1
# the slot's system partition, by name: root=PARTUUID= is the same one
slot=
for w in $($B cat /proc/cmdline); do
    case $w in android_slotsufix=*) slot=${w#android_slotsufix=} ;; esac
done
dev=
n=0
while [ -z "$dev" ] && [ $n -lt 100 ]; do
    dev=$($B grep -lx "PARTNAME=system$slot" /sys/class/block/*/uevent 2>/dev/null)
    dev=${dev%/uevent}
    dev=${dev##*/}
    [ -n "$dev" ] || $B sleep 0.1
    n=$((n + 1))
done
echo "kiln-sim: system$slot = $dev"
if [ -e /sys/class/tty/hvc0 ]; then
    # nodes of their own, not links: udev makes /dev/hvc* root's again
    node() { $B rm -f "$2"; $B mknod -m 666 "$2" c $($B sed 's/:/ /' /sys/class/tty/hvc$1/dev); }
    node 0 /dev/ttyS6
    $B mkdir -p /dev/serial/by-path
    i=1
    for port in 1.3 1.4 1.2 1.1; do
        node $i /dev/serial/by-path/platform-xhci-hcd.0.auto-usb-0:$port:1.0
        i=$((i + 1))
    done
fi
$M -t squashfs -o ro "/dev/$dev" /mnt || { echo "kiln-sim: no root"; exec $B sh; }
$B umount /proc /sys
$M -o move /dev /mnt/dev
exec $B switch_root /mnt /sbin/init
I
chmod 755 "$R/init"
(cd "$R" && find . | LC_ALL=C sort | cpio -o -H newc --owner 0:0 --quiet) | gzip -9n > "$OUT"
echo "made $OUT ($(stat -c %s "$OUT") bytes)"
