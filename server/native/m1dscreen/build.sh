#!/bin/bash
# The emulated Sovol M1D's display hardware for its own screen programs
# (arm64, run under qemu-aarch64): libmali.so.0 (gpu.c) with Mesa from
# Debian 11, the printer's own release, and libkilnpanel.so (panel.c).
# usage: build.sh OUT        needs docker and qemu-user (binfmt)
set -euo pipefail
[ $# = 1 ] || { sed -n '2,/^set /p' "$0" | sed '$d'; exit 2; }
HERE=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$1"
OUT=$(realpath "$1")
docker run --rm --platform linux/arm64 -v "$HERE:/src:ro" -v "$OUT:/out" -e OWNER="$(id -u):$(id -g)" \
    debian:bullseye bash -euc '
export DEBIAN_FRONTEND=noninteractive
# (Debian 11 is past its support, its security packages are off the mirrors:
# the archive the image itself was made from, which it names)
sed -i "/^deb /d; s/^# deb /deb /" /etc/apt/sources.list
apt-get -o Acquire::Check-Valid-Until=false update -qq
apt-get -o Acquire::Retries=5 install -qqy --no-install-recommends gcc libc6-dev libegl1 libegl-mesa0 libgles2 \
    libgl1-mesa-dri libegl-dev libgles-dev >/dev/null
G=/out/kiln-gpu; L=/usr/lib/aarch64-linux-gnu
rm -rf $G; mkdir -p $G/dri
cp $L/libEGL.so.1 $L/libEGL_mesa.so.0 $L/libGLESv2.so.2 $L/libGLdispatch.so.0 $G/
cp -L $L/dri/swrast_dri.so $G/dri/
# what those need that is not in the C library (the printer has that)
ldd $G/*.so* $G/dri/*.so | awk "/=> \//{print \$3}" | sort -u |
    grep -vE "/(libc|libm|libdl|libpthread|librt|libstdc\+\+|libgcc_s|ld-linux.*)\.so" |
    while read -r f; do cp -Ln "$f" $G/; done
echo "{\"file_format_version\": \"1.0.0\", \"ICD\": {\"library_path\": \"/usr/lib/kiln-gpu/libEGL_mesa.so.0\"}}" > $G/50_mesa.json
gcc -O2 -Wall -shared -fPIC -Wl,-soname,libmali.so.0 -Wl,--disable-new-dtags,-rpath,/usr/lib/kiln-gpu \
    -Wl,--no-as-needed -o /out/libmali.so.0 /src/gpu.c $L/libGLESv2.so.2 -ldl
gcc -O2 -Wall -Wno-unused-result -shared -fPIC -o /out/libkilnpanel.so /src/panel.c -ldl
chown -R $OWNER /out'
