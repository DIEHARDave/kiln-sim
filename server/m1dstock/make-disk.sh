#!/bin/bash
# Kiln simulator: the disk and the first program (initramfs) for the Sovol
# M1D's system in a VM (m1dsystem.py): the printer's whole root file system
# from its backup, with
#  - the modules of build-kernel.sh's kernel in place of the printer's
#  - /etc/wpa_supplicant.conf with the emulated Wi-Fi network in place of the
#    printer's own networks (their passwords stay out of the VM)
# Everything else the VM needs is added at boot, in /run (kiln-init, guest/).
# usage: make-disk.sh BACKUP.tar.gz KERNEL_DIR OUT_DIR
#        ->  OUT_DIR/disk.img, OUT_DIR/initrd.gz
set -euo pipefail
[ $# = 3 ] || { sed -n '2,/^set /p' "$0" | sed '$d'; exit 2; }
HERE=$(cd "$(dirname "$0")" && pwd)
BACKUP=$(realpath "$1"); KERNEL=$(realpath "$2")
mkdir -p "$3"; OUT=$(realpath "$3")
docker run --rm -i --platform linux/amd64 -e OWNER="$(id -u):$(id -g)" -v "$BACKUP:/backup.tar.gz:ro" \
    -v "$KERNEL:/kernel:ro" -v "$HERE:/src:ro" -v "$OUT:/out" debian:bullseye-slim bash -euo pipefail <<'EOI'
sed -i -e '/^deb /d' -e 's/^# deb http/deb [check-valid-until=no] http/' /etc/apt/sources.list
dpkg --add-architecture arm64
apt-get update -qq
apt-get install -y -qq e2fsprogs cpio >/dev/null 2>&1
mkdir -p /out/tmp/r /out/tmp/i/bin
trap 'rm -rf /out/tmp' EXIT
cd /out/tmp
apt-get download -qq busybox-static:arm64 2>/dev/null
dpkg-deb -x busybox-static_*.deb bb
cp bb/bin/busybox i/bin/
install -m 755 /src/kiln-init i/init
(cd i && find . | cpio -o -H newc --quiet | gzip) > /out/initrd.gz
P=$( (tar tzf /backup.tar.gz 2>/dev/null || true) | head -1)
[[ "$P" == ./* ]] && P=./ || P=
# (/root has a 4 GB factory test file; the printer's own files under
# printer_data and what m1dsetup.sh took come over the VM's shared home)
tar xzf /backup.tar.gz -C r --numeric-owner --exclude="${P}root/*" --exclude="${P}dev/*" \
    --exclude="${P}var/cache/*" --exclude="${P}home/sovol/klipper" --exclude="${P}home/sovol/moonraker" \
    --exclude="${P}home/sovol/mainsail" --exclude="${P}home/sovol/printer_data/[!s]*"
rm -rf r/lib/modules/4.9.170
tar xf /kernel/modules.tar -C r/usr
cat > r/etc/wpa_supplicant.conf <<'EOC'
ctrl_interface=/var/run/wpa_supplicant
update_config=1

network={
	ssid="Kiln"
	psk="kilnkiln"
}
EOC
size=$(( $(du -sm r | cut -f1) + 2048 ))
rm -f /out/disk.img
mke2fs -q -t ext4 -O ^metadata_csum,^64bit -d r /out/disk.img "${size}M"
chown "$OWNER" /out/disk.img /out/initrd.gz
ls -las /out/disk.img /out/initrd.gz
EOI
