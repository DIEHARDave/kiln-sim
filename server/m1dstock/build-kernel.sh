#!/bin/bash
# Kiln simulator: the kernel for the Sovol M1D's system in a VM (run.sh):
# the printer's version (4.9.170, from kernel.org) with the printer's own
# configuration, less what is Allwinner's, plus what QEMU's virt board has.
# The drivers an add-on meets are the printer's then: USB, network, serial,
# video, Bluetooth. Builds in a Debian container (docker).
# usage: build-kernel.sh <work dir> <the printer's /proc/config.gz, unpacked>
#        ->  <work dir>/Image, <work dir>/modules.tar
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
W=$(realpath -m "${1:?usage: build-kernel.sh WORKDIR CONFIG}")
CONFIG=$(realpath "${2:?usage: build-kernel.sh WORKDIR CONFIG}")
V=4.9.170
mkdir -p "$W/out"
cd "$W"
[ -f linux-$V.tar.xz ] || curl -sSfL -o linux-$V.tar.xz "https://cdn.kernel.org/pub/linux/kernel/v4.x/linux-$V.tar.xz"
[ -d linux-$V ] || tar xJf linux-$V.tar.xz
cp "$HERE/kilnfb.c" linux-$V/drivers/video/fbdev/
grep -q kilnfb linux-$V/drivers/video/fbdev/Makefile || echo 'obj-y += kilnfb.o' >> linux-$V/drivers/video/fbdev/Makefile
# (a line in the log for each channel of each scan)
sed -i '/wiphy_debug(hw->wiphy, "%s (idx=%d)/d' linux-$V/drivers/net/wireless/mac80211_hwsim.c
[ "$CONFIG" = "$W/sovol.config" ] || cp "$CONFIG" sovol.config
cat > frag.config <<'EOC'
CONFIG_LOCALVERSION=""
CONFIG_LOCALVERSION_AUTO=n
# QEMU's virt board
CONFIG_ARCH_VEXPRESS=y
CONFIG_PCI=y
CONFIG_PCI_HOST_GENERIC=y
CONFIG_VIRTIO=y
CONFIG_VIRTIO_MMIO=y
CONFIG_VIRTIO_PCI=y
CONFIG_VIRTIO_BLK=y
CONFIG_VIRTIO_NET=y
CONFIG_VIRTIO_CONSOLE=y
CONFIG_VIRTIO_INPUT=y
CONFIG_HW_RANDOM=y
CONFIG_HW_RANDOM_VIRTIO=y
CONFIG_SERIAL_AMBA_PL011=y
CONFIG_SERIAL_AMBA_PL011_CONSOLE=y
# (the printer's console and Bluetooth are ttyS0 and ttyS1)
CONFIG_SERIAL_8250=y
CONFIG_SERIAL_8250_CONSOLE=y
CONFIG_SERIAL_8250_PCI=y
CONFIG_SERIAL_8250_NR_UARTS=4
CONFIG_SERIAL_8250_RUNTIME_UARTS=4
# (kilnfb.c needs these: the drawing the fb core lends its drivers)
CONFIG_FB=y
CONFIG_FB_SIMPLE=y
CONFIG_NET_9P=y
CONFIG_NET_9P_VIRTIO=y
CONFIG_9P_FS=y
CONFIG_9P_FS_POSIX_ACL=n
CONFIG_OVERLAY_FS=y
CONFIG_DEVTMPFS=y
CONFIG_DEVTMPFS_MOUNT=y
CONFIG_BLK_DEV_INITRD=y
CONFIG_INPUT_UINPUT=y
# its USB: EHCI, as the H616's
CONFIG_USB_EHCI_HCD=y
CONFIG_USB_EHCI_PCI=y
CONFIG_USB_OHCI_HCD=y
CONFIG_USB_OHCI_HCD_PCI=y
CONFIG_USB_ACM=y
CONFIG_USB_SERIAL=y
CONFIG_USB_SERIAL_CH341=y
CONFIG_USB_SERIAL_CP210X=y
CONFIG_USB_SERIAL_FTDI_SIO=y
CONFIG_USB_STORAGE=y
CONFIG_MEDIA_SUPPORT=y
CONFIG_MEDIA_CAMERA_SUPPORT=y
CONFIG_MEDIA_USB_SUPPORT=y
CONFIG_VIDEO_V4L2=y
CONFIG_USB_VIDEO_CLASS=m
# can0 and the Wi-Fi
CONFIG_CAN=y
CONFIG_CAN_RAW=y
CONFIG_CAN_DEV=y
CONFIG_CAN_VCAN=y
CONFIG_CAN_GS_USB=m
CONFIG_VETH=y
CONFIG_BRIDGE=y
CONFIG_NET_NS=y
CONFIG_MAC80211=y
CONFIG_MAC80211_HWSIM=y
# Bluetooth on a UART
CONFIG_BT=y
CONFIG_BT_BREDR=y
CONFIG_BT_LE=y
CONFIG_BT_RFCOMM=y
CONFIG_BT_HCIUART=y
CONFIG_BT_HCIUART_H4=y
# (the printer's drivers for its own Wi-Fi, screen and cameras aren't here)
CONFIG_DEBUG_INFO=n
EOC
cat > inner.sh <<'EOI'
set -e
# (the mirrors have dropped some of bullseye's packages: the snapshot archive
# the image's own list names has them)
sed -i -e '/^deb /d' -e 's/^# deb http/deb [check-valid-until=no] http/' /etc/apt/sources.list
apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq build-essential gcc-aarch64-linux-gnu bc bison flex libssl-dev kmod cpio python3 >/dev/null
cd /w/linux-*/
# (this dtc has a variable twice, which gcc 10 no longer merges)
sed -i 's/^YYLTYPE yylloc;/extern YYLTYPE yylloc;/' scripts/dtc/dtc-lexer.lex.c_shipped scripts/dtc/dtc-lexer.l
export ARCH=arm64 CROSS_COMPILE=aarch64-linux-gnu-
cp /w/sovol.config /w/out/.config
./scripts/kconfig/merge_config.sh -m -O /w/out /w/out/.config /w/frag.config >/w/merge.log 2>&1
make O=/w/out olddefconfig >/dev/null 2>&1
make O=/w/out -j"$(nproc)" Image modules >/w/build.log 2>&1 || { grep -nE "error|Error" /w/build.log | head -30; exit 1; }
rm -rf /w/mod && make O=/w/out INSTALL_MOD_PATH=/w/mod modules_install >/dev/null
tar cf /w/modules.tar -C /w/mod lib
cp /w/out/arch/arm64/boot/Image /w/Image
chown -R "$HOSTUID" /w
EOI
docker run --rm --platform linux/amd64 -e HOSTUID="$(id -u):$(id -g)" -v "$W":/w debian:bullseye-slim bash /w/inner.sh
ls -la "$W/Image" "$W/modules.tar"
