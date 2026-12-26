#!/bin/bash
# Set up the emulated Sovol M1D (m1drun.sh) in DIR from a printer's backup:
#  - fw: the seven boards' firmware, built from the printer's own ~/klipper
#    (Sovol's fork) with the CAN ids printer.cfg names, and a boot loader
#    for each (*.boot.bin)
#  - run/root: the printer's files (/home/sovol, /usr/local/etc, its nginx
#    site), klippy with the native chelper and this checkout's lockstep glue
#  - run/venv, run/moonraker-env: their Python on this machine
#  - run/klippy-env: the printer's own ~/klippy-env for the scripts its
#    macros run (OpenCV and the nozzle detector, the versions it has)
#  - run/photos/printer: the printer's calibration photos of its nozzles, for
#    the emulated nozzle camera
#  - run/screen-root, run/screen-hw: the printer's root file system for its
#    touchscreen's programs (arm64), and the drivers they get (m1dscreen/)
#  - qemu-kiln: QEMU with the kiln machines (qemu/setup.sh)
#  - with KERNEL_CONFIG=FILE (the printer's /proc/config.gz, unpacked), the
#    printer's whole system in a VM (server/m1dstock/README.md): kernel,
#    system, run/radio-env and QEMU for arm64
# usage: m1dsetup.sh BACKUP.tar.gz [DIR]      (DIR default /data/dev/m1d)
#        BACKUP: the printer's root file system, e.g. from
#        ssh sovol@PRINTER sudo tar cz -C / --one-file-system . > BACKUP.tar.gz
# Sovol's files stay in DIR: none of them belong in this repo.
# Needs arm-none-eabi-gcc, gcc, bubblewrap, qemu-user (binfmt) and docker (the
# nginx image, and Debian's arm64 one to build m1dscreen/). The VM: also
# libslirp-dev, libpixman-1-dev, libattr1-dev, libcap-ng-dev and mtools.
set -euo pipefail
[ $# -ge 1 ] || { sed -n '2,/^set /p' "$0" | sed '$d'; exit 2; }
SIM=$(cd "$(dirname "$0")/../.." && pwd)
BACKUP=$(realpath "$1")
M=${2:-/data/dev/m1d}
D=$M/run
mkdir -p "$M/fw" "$D"
M=$(realpath "$M")
D=$M/run

if [ ! -d "$D/root" ]; then
    T=$(mktemp -d "$M/tmp.XXXX")
    trap 'rm -rf "$T"' EXIT
    # the names start with ./ or not, as the tar was made
    P=$( (tar tzf "$BACKUP" 2>/dev/null || true) | head -1)
    [[ "$P" == ./* ]] && P=./ || P=
    H=${P}home/sovol
    tar xzf "$BACKUP" -C "$T" --no-same-owner \
        --exclude="$H/printer_data/gcodes/*" --exclude="$H/printer_data/logs/*" \
        "$H"/{klipper,moonraker,moonraker-timelapse,mainsail,mainsail-config,printer_data,patch,plr_app,.plr_data} \
        "${P}usr/local/etc" "${P}etc/nginx/sites-available/mainsail" "${P}etc/nginx/conf.d"
    for p in klipper moonraker mainsail mainsail-config printer_data/config/printer.cfg; do
        [ -e "$T/home/sovol/$p" ] || { echo "no /home/sovol/$p in $BACKUP" >&2; exit 1; }
    done
    mkdir -p "$D/root.new/home/pyodide" "$D/root.new/stock/usr/local" "$D/root.new/nginx" "$D/root.new/udev"
    mv "$T/home/sovol" "$D/root.new/home/sovol"
    mv "$T/usr/local/etc" "$D/root.new/stock/usr/local/etc"
    cp "$T/etc/nginx/sites-available/mainsail" "$T"/etc/nginx/conf.d/*.conf "$D/root.new/nginx/"
    ln -s home/sovol/klipper/klippy "$D/root.new/klippy"
    rm -rf "$T"
    mv "$D/root.new" "$D/root"
fi
cp "$SIM/py/kiln_lockstep.py" "$SIM/py/kiln_shims.py" "$D/root/home/pyodide/"

# the firmware. CONFIG: f4usb (the USB-CAN bridge), f4can, f1can. Sovol gives
# each board its CAN id in chipid.c's last id byte: the F407's in the
# array's initializer, the F103's assigned after it.
K=$M/klipper
[ -d "$K" ] || cp -r "$D/root/home/sovol/klipper" "$K"
build() {       # NAME ID CONFIG
    local bus=MMENU
    [ -f "$M/fw/$1.bin" ] && return 0
    cp "$K/src/stm32/chipid.c" "$M/chipid.orig"
    if [ "$3" = f1can ]; then
        sed -i "/CHIP_UID_LEN -1\] = 0x80;/s/0x80/$2/" "$K/src/stm32/chipid.c"
    else
        sed -i "/custumUID\[\] = {/s/0x8f }/$2 }/" "$K/src/stm32/chipid.c"
    fi
    grep -q "custumUID.*$2[; ]" "$K/src/stm32/chipid.c"
    {
        echo CONFIG_LOW_LEVEL_OPTIONS=y
        echo CONFIG_MACH_STM32=y
        case $3 in
            f4usb) echo CONFIG_MACH_STM32F407=y; echo CONFIG_STM32_USBCANBUS_PA11_PA12=y; bus=CMENU ;;
            f4can) echo CONFIG_MACH_STM32F407=y ;;
            f1can) echo CONFIG_MACH_STM32F103=y ;;
        esac
        echo "CONFIG_STM32_${bus}_CANBUS_PB8_PB9=y"
        echo CONFIG_CANBUS_FREQUENCY=1000000
    } > "$K/.config"
    local rc=0
    { make -C "$K" olddefconfig && make -C "$K" clean && make -C "$K" -j"$(nproc)"; } > "$M/fw/$1.build.log" 2>&1 || rc=$?
    mv "$M/chipid.orig" "$K/src/stm32/chipid.c"
    [ $rc = 0 ] || { tail -20 "$M/fw/$1.build.log" >&2; exit 1; }
    cp "$K/out/klipper.bin" "$M/fw/$1.bin"
    cp "$K/out/klipper.dict" "$M/fw/$1.dict"
    echo "firmware: $1"
}
build mcu 0x48 f4usb
build main_mcu 0x8f f4can
build extruder_mcu 0x91 f1can
build flexible_extruder_mcu 0x92 f1can
build nozzle_heater_mcu 0x8b f1can
build auxiliary_feed_mcu 0x88 f1can
build chamber_hot_mcu 0x93 f1can

# the boot loaders: CanBoot (now Katapult) of the time of Sovol's Klipper,
# which carries its flash_can.py. A stand-in: Sovol's own loaders aren't in
# the backup. A board has the same id in both.
C=$M/canboot
[ -d "$C" ] || git clone -q --depth 1 --branch v0.0.1 https://github.com/Arksine/katapult "$C"
loader() {      # NAME ID CONFIG
    [ -f "$M/fw/$1.boot.bin" ] && return 0
    git -C "$C" checkout -q -- src/stm32/chipid.c
    sed -i "s/^chipid_init(void)\$/&/;/^chipid_init/,/^}/{s/^{/{\n    static const uint8_t uid[] = { 0x12, 0x34, 0x56, 0x78, 0x99, 0xAB, 0xCD, 0xEF, 0x01, 0x23, 0x45, $2 };/;s/UID_BASE/uid/}" \
        "$C/src/stm32/chipid.c"
    {
        echo CONFIG_LOW_LEVEL_OPTIONS=y
        echo CONFIG_MACH_STM32=y
        case $3 in
            f4usb) echo CONFIG_MACH_STM32F407=y; echo CONFIG_STM32_APP_START_8000=y; echo CONFIG_STM32_USB_PA11_PA12=y ;;
            f4can) echo CONFIG_MACH_STM32F407=y; echo CONFIG_STM32_APP_START_8000=y ;;
            f1can) echo CONFIG_MACH_STM32F103=y; echo CONFIG_STM32_APP_START_2000=y ;;
        esac
        [ "$3" = f4usb ] || echo CONFIG_STM32_CANBUS_PB8_PB9=y
        echo CONFIG_CANBUS_FREQUENCY=1000000
        echo "# CONFIG_ENABLE_DOUBLE_RESET is not set"      # (half a second at each start)
    } > "$C/.config"
    { make -C "$C" olddefconfig && make -C "$C" clean && make -C "$C"; } > "$M/fw/$1.boot.log" 2>&1 \
        || { tail -20 "$M/fw/$1.boot.log" >&2; exit 1; }
    cp "$C/out/canboot.bin" "$M/fw/$1.boot.bin"
    echo "boot loader: $1"
}
loader mcu 0x48 f4usb
loader main_mcu 0x8f f4can
loader extruder_mcu 0x91 f1can
loader flexible_extruder_mcu 0x92 f1can
loader nozzle_heater_mcu 0x8b f1can
loader auxiliary_feed_mcu 0x88 f1can
loader chamber_hot_mcu 0x93 f1can

if [ ! -x "$D/venv/bin/python" ]; then
    python3 -m venv "$D/venv"
    "$D/venv/bin/pip" -q install cffi greenlet jinja2 numpy opencv-python-headless pyserial markupsafe requests
fi
if [ ! -x "$D/moonraker-env/bin/python" ]; then
    # Moonraker's requirements, the versions this machine's Python has
    # wheels for
    python3 -m venv "$D/moonraker-env"
    "$D/moonraker-env/bin/pip" -q install tornado pyserial pyserial-asyncio pillow \
        streaming-form-data distro inotify-simple libnacl paho-mqtt==1.6.1 zeroconf \
        preprocess-cancellation jinja2 dbus-next apprise ldap3 python-periphery importlib_metadata
fi
if [ ! -x "$D/klippy-env/bin/python" ]; then
    # Python 3.9, as the printer's: tflite-runtime has no newer wheels
    python3 -m venv "$D/uv"
    "$D/uv/bin/pip" -q install uv
    export UV_PYTHON_INSTALL_DIR=$D/python
    "$D/uv/bin/uv" venv -q --python 3.9 "$D/klippy-env"
    "$D/uv/bin/uv" pip install -q --python "$D/klippy-env/bin/python" numpy==1.26.4 \
        opencv-python-headless==4.11.0.86 tflite-runtime==2.13.0 requests
fi
if [ ! -d "$D/photos/printer" ]; then
    # (a copy: each calibration on the emulated printer takes new ones)
    mkdir -p "$D/photos/printer"
    cp "$D/root/home/sovol/klipper/imgs"/{nozzle_[0-6].jpg,mm_per_px_calib_result.json,mm_per_px_calib_result_[1-6].json} \
        "$D/photos/printer/" || echo "not every nozzle has a photo in the backup: those are drawn" >&2
fi
if [ ! -d "$D/screen-root" ]; then
    P=$( (tar tzf "$BACKUP" 2>/dev/null || true) | head -1)
    [[ "$P" == ./* ]] && P=./ || P=
    rm -rf "$D/screen-root.new"
    mkdir -p "$D/screen-root.new"
    # (devices can't be made here, and none are used)
    tar xzf "$BACKUP" -C "$D/screen-root.new" --no-same-owner --exclude="${P}dev/*" --exclude="${P}root/*" \
        --exclude="${P}var/cache/*" --exclude="${P}var/log/*" --exclude="${P}usr/share/doc/*" \
        --exclude="${P}opt/qt5.12-arm64_back" --exclude="${P}opt/qt5.12-arm64/include" \
        --exclude="${P}home/sovol/[!m]*" --exclude="${P}home/sovol/.[!.]*" \
        --exclude="${P}home/sovol/mainsail*" --exclude="${P}home/sovol/moonraker" \
        --exclude="${P}home/sovol/moonraker-timelapse"
    [ -x "$D/screen-root.new/opt/sovol_ui" ] || { echo "no /opt/sovol_ui in $BACKUP" >&2; exit 1; }
    mv "$D/screen-root.new" "$D/screen-root"
fi
[ -d "$D/screen-hw/kiln-gpu" ] || "$SIM/server/native/m1dscreen/build.sh" "$D/screen-hw"
rm -f "$D/root/klippy/chelper/c_helper.so"
bash "$SIM/py/native/build_chelper_native.sh" "$D/root/klippy" >/dev/null
if [ ! -x "$M/qemu-kiln/build/qemu-system-arm" ]; then
    [ -d "$M/qemu-kiln" ] || git clone -q --depth 1 --branch v11.1.4 https://gitlab.com/qemu-project/qemu.git "$M/qemu-kiln"
    bash "$SIM/qemu/setup.sh" "$M/qemu-kiln"
    mkdir -p "$M/qemu-kiln/build"
    (cd "$M/qemu-kiln/build" && ../configure --target-list=arm-softmmu --disable-docs --disable-tools --disable-pixman \
        --disable-sdl --disable-gtk --disable-vnc --disable-slirp --disable-werror >configure.log 2>&1 && ninja qemu-system-arm >ninja.log 2>&1) \
        || { tail -20 "$M"/qemu-kiln/build/*.log >&2; exit 1; }
fi
if [ -n "${KERNEL_CONFIG:-}" ] || [ -f "$M/kernel/Image" ]; then
    S=$SIM/server/m1dstock
    [ -f "$M/kernel/Image" ] || "$S/build-kernel.sh" "$M/kernel" "$KERNEL_CONFIG"
    [ -f "$M/system/disk.img" ] || "$S/make-disk.sh" "$BACKUP" "$M/kernel" "$M/system"
    if [ ! -x "$D/radio-env/bin/python" ]; then
        python3 -m venv "$D/radio-env"
        "$D/radio-env/bin/pip" -q install bumble==0.0.236 opencv-python-headless numpy
    fi
    if [ ! -x "$M/qemu-kiln/build-a64/qemu-system-aarch64" ]; then
        bash "$SIM/qemu/setup.sh" "$M/qemu-kiln"
        mkdir -p "$M/qemu-kiln/build-a64"
        (cd "$M/qemu-kiln/build-a64" && ../configure --target-list=aarch64-softmmu --enable-slirp --enable-virtfs --disable-docs \
            --disable-tools --disable-sdl --disable-gtk --disable-vnc --disable-werror >configure.log 2>&1 \
            && ninja qemu-system-aarch64 >ninja.log 2>&1) || { tail -20 "$M"/qemu-kiln/build-a64/*.log >&2; exit 1; }
    fi
fi
echo "M1D set up in $M: D=$D FW=$M/fw QEMU=$M/qemu-kiln/build/qemu-system-arm $SIM/server/native/m1drun.sh"
