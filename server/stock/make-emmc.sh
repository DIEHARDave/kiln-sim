#!/bin/sh
# make-emmc.sh FACTORY.img BOOTCHAIN.img BACKUP_GPT.img OUT.img
# The T1's eMMC as FLSun's factory image leaves it: FLSun's GPT (from a
# stock eMMC backup: its first 229376 sectors and its last 34), then the
# factory image's partitions written by Kiln OS's kiln-flsun-factory, run
# on a loop device. KILN_FLSUN_FACTORY_LIB: the folder with
# kiln-flsun-factory, emmc-gpt.py and flsun-factory-write.
set -e
[ $# -eq 4 ] || { sed -n 2,7p "$0"; exit 2; }
factory=$1 bootchain=$2 backup=$3 out=$4
lib=${KILN_FLSUN_FACTORY_LIB:?set KILN_FLSUN_FACTORY_LIB}
size=7818182656  # the T1's eMMC
rm -f "$out"
truncate -s $size "$out"
dd if="$bootchain" of="$out" conv=notrunc,sparse bs=1M status=none
dd if="$backup" of="$out" bs=512 seek=$((size / 512 - 34)) conv=notrunc status=none
loop=$(sudo losetup -f --show "$out")
trap 'sudo losetup -d $loop' EXIT
sudo chmod 666 "$loop"
plan=$(mktemp -d)
env KILN_FACTORY_TEST_DISK=$(basename "$loop") KILN_FACTORY_TEST_LIB="$lib" \
    python3 "$lib/kiln-flsun-factory" prepare "$factory" --out "$plan"
sudo env KILN_FACTORY_TEST_DISK=$(basename "$loop") KILN_FACTORY_TEST_LIB="$lib" \
    python3 "$lib/kiln-flsun-factory" write "$plan" --yes
rm -rf "$plan"
