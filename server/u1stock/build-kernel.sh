#!/bin/bash
# Kiln simulator: the kernel for the stock U1's VM when it boots from the
# eMMC image (u1boot.py). The stock system partitions are zstd squashfs,
# which PAXX's virt kernel (run.sh's default) can't read. Same source
# (Rockchip develop-6.1) and PAXX's open config, plus zstd squashfs, a PCI
# host and SDHCI on PCI. Builds in a Debian container (docker).
# usage: build-kernel.sh <work dir>   ->  <work dir>/out/arch/arm64/boot/Image
set -e
W="$(realpath -m "${1:?usage: build-kernel.sh <work dir>}")"
mkdir -p "$W" && cd "$W"
[ -f base.config ] || curl -sL -o base.config https://github.com/Snapmaker-U1-Extended-Firmware/base-kernel/releases/download/20260112-d688db2/kernel-open-6.1-20260112-d688db2.config
[ -d kernel/.git ] || git clone -q --depth=1 --single-branch --branch=develop-6.1 https://github.com/rockchip-linux/kernel.git kernel
cat > frag.config <<EOC
CONFIG_SQUASHFS_ZSTD=y
CONFIG_PCI_HOST_GENERIC=y
CONFIG_MMC_SDHCI_PCI=y
CONFIG_LOCALVERSION_AUTO=n
EOC
cat > inner.sh <<'EOI'
set -e
apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq build-essential gcc-aarch64-linux-gnu bc bison flex libssl-dev libelf-dev python3 lz4 cpio kmod >/dev/null
cd /w/kernel
export ARCH=arm64 CROSS_COMPILE=aarch64-linux-gnu-
mkdir -p /w/out
cp /w/base.config /w/out/.config
./scripts/kconfig/merge_config.sh -m -O /w/out /w/out/.config /w/frag.config >/dev/null
make O=/w/out olddefconfig >/dev/null
make O=/w/out -j"$(nproc)" Image >/w/build.log 2>&1 || { tail -40 /w/build.log; exit 1; }
chown -R "$HOSTUID" /w/out /w/build.log
ls -la /w/out/arch/arm64/boot/Image
EOI
docker run --rm -e HOSTUID="$(id -u):$(id -g)" -v "$W":/w debian:bookworm bash /w/inner.sh
