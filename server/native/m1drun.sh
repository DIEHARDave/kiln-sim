#!/bin/bash
# The emulated Sovol M1D on this machine: seven native QEMU boards
# (qemu/hw/arm/kiln_m1d.c) in lockstep with Sovol's klippy
# (py/native/kiln_native.py --m1d), Sovol's Moonraker and Mainsail behind the
# printer's own nginx site. They see the printer's paths (/home/sovol,
# /usr/local/etc) in a mount namespace (bubblewrap). m1dsetup.sh makes the
# files from a printer's backup.
#
# usage: m1drun.sh [start|stop|status]
#        m1drun.sh sh [COMMAND...]    a shell on the "printer" as its user:
#            ~ is /home/sovol; sudo and systemctl (klipper, moonraker) work,
#            so an add-on's own installer runs as on the printer
# env:   D (setup's directory), R (the run's, D/r), QEMU, FW (the boards'
#        firmware: mcu.bin ...), PACE (1.0; "" = as fast as it goes), QUANTUM,
#        CONTROL_PORT (7184: /state, /peripherals), WEB_PORT (7187; "" = no
#        nginx), READER_PORT (7185: /reader, a card reader on the printer's
#        USB, usbreader.py; none is plugged in at first), CAMERA_PORT (7186:
#        /camera, the nozzle camera, nozzlecam.py), SCREEN_PORT (7188:
#        /screen/, the printer's touchscreen, m1dpanel.py; "" = no screen).
#        Moonraker's port is its moonraker.conf's (7125).
set -euo pipefail
SIM=$(cd "$(dirname "$0")/../.." && pwd)
D=${D:-/data/dev/m1d/run}
R=${R:-$D/r}
Q=${QEMU:-/data/dev/m1d/qemu-kiln/build/qemu-system-arm}
FW=${FW:-/data/dev/m1d/fw}
ROOT=$D/root
HOMEDIR=$ROOT/home/sovol
WEB_PORT=${WEB_PORT-7187}
WEB_NAME=kiln-m1d-web
SCREEN_PORT=${SCREEN_PORT-7188}
# board, machine, firmware, and the core's speed (icount's shift: 2^n ns an
# instruction, about what a 168 MHz M4 and a 72 MHz M3 take)
BOARDS=(mcu:mcu:mcu:3 main:main:main_mcu:3 t0:t0:extruder_mcu:4 flex:flex:flexible_extruder_mcu:4
        nozzle:nozzle:nozzle_heater_mcu:4 feed:feed:auxiliary_feed_mcu:4
        chamber:chamber:chamber_hot_mcu:4)

# the printer's own view of its files; none of this machine's D-Bus (Moonraker
# would find this machine's services there)
# /dev and /sys/class/tty are the printer's: its USB is usbreader.py's
NS=(bwrap --dev-bind / / --bind "$R/dev" /dev)
for n in null zero full random urandom tty pts shm; do NS+=(--dev-bind "/dev/$n" "/dev/$n"); done
# (ptmx must have its pts next to it on its own mount: a link into .host)
NS+=(--dev-bind /dev /dev/.host --bind "$R/tty" /sys/class/tty --tmpfs /home --bind "$HOMEDIR" /home/sovol
    --bind "$ROOT/stock/usr/local/etc" /usr/local/etc
    --bind "$ROOT/udev" /etc/udev/rules.d --tmpfs /run/dbus
    --ro-bind "$D/klippy-env" /home/sovol/klippy-env --bind "$D/moonraker-env" /home/sovol/moonraker-env
    --bind "$R/thermal" /sys/class/thermal --chdir /home/sovol
    --setenv HOME /home/sovol --setenv USER sovol --setenv LOGNAME sovol
    --setenv KILN_M1D_RUN "$R" --setenv KILN_M1D_CAMERA "${CAMERA_PORT:-7186}"
    --setenv PATH "$SIM/server/native/m1dbin:/usr/local/bin:/usr/bin:/bin")

stop_pid() {        # NAME...: each one's whole session (setsid made it)
    local n p i
    for n in "$@"; do
        [ -e "$R/$n.pid" ] || continue
        p=$(cat "$R/$n.pid")
        # Moonraker closes its database; klippy and a parked board don't
        # answer SIGTERM
        if [ "$n" = moonraker ]; then
            pkill -s "$p" 2>/dev/null || true
            for i in $(seq 50); do pgrep -s "$p" >/dev/null || break; sleep 0.1; done
        fi
        pkill -9 -s "$p" 2>/dev/null || true
        for i in $(seq 50); do pgrep -s "$p" >/dev/null || break; sleep 0.1; done
        rm -f "$R/$n.pid"
    done
}

start_klipper() {
    local b n m f shift i B=() PACEARG=()
    # the SoC's temperature sensor (Sovol's [temperature_sensor Host_temp])
    mkdir -p "$R/thermal/thermal_zone0"
    echo 45000 > "$R/thermal/thermal_zone0/temp"
    rm -f "$R"/*.kb "$R"/*.kiln "$HOMEDIR/printer_data/logs/klippy.log"
    for b in "${BOARDS[@]}"; do B+=(--board "${b%%:*}=/none/${b%%:*}"); done
    [ -n "${PACE-1.0}" ] && PACEARG=(--pace "${PACE-1.0}")
    setsid "${NS[@]}" \
        "$D/venv/bin/python" "$SIM/py/native/kiln_native.py" --root "$ROOT" --bridge-dir "$R" \
        "${B[@]}" --config /home/sovol/printer_data/config/printer.cfg \
        -a /home/sovol/printer_data/comms/klippy.sock -I "$R/printer" \
        -l /home/sovol/printer_data/logs/klippy.log "${PACEARG[@]}" --m1d \
        --quantum "${QUANTUM:-0.0005}" --control-port "${CONTROL_PORT:-7184}" \
        --keep "$R/world.json" </dev/null >"$R/host.out" 2>&1 &
    echo $! > "$R/host.pid"
    for b in "${BOARDS[@]}"; do
        IFS=: read -r n m f shift <<< "$b"
        for i in $(seq 200); do [ -f "$R/$n.kb" ] && break; sleep 0.05; done
        KILN_BRIDGE=$R/$n.kb setsid "$Q" -M "kiln-m1d-$m" -kernel "$FW/$f.bin" \
            -icount "shift=$shift,sleep=off" -nographic -monitor none -serial null \
            -d unimp,guest_errors -D "$R/$n.log" </dev/null >"$R/$n.out" 2>&1 &
        echo $! > "$R/$n.pid"
    done
}

stop_klipper() { stop_pid host mcu main t0 flex nozzle feed chamber; }

start_moonraker() {
    setsid "${NS[@]}" "$D/moonraker-env/bin/python" /home/sovol/moonraker/moonraker/moonraker.py \
        -d /home/sovol/printer_data </dev/null >"$R/moonraker.out" 2>&1 &
    echo $! > "$R/moonraker.pid"
}

start_reader() {
    setsid python3 "$SIM/server/native/usbreader.py" "$R/dev" "$R/tty" "${READER_PORT:-7185}" \
        "$R/reader.json" </dev/null >"$R/reader.out" 2>&1 &
    echo $! > "$R/reader.pid"
}

start_camera() {
    # (the printer's Python: it has OpenCV)
    setsid "$D/klippy-env/bin/python" "$SIM/server/native/nozzlecam.py" "$R/dev" "$D/photos" \
        "${CAMERA_PORT:-7186}" "${CONTROL_PORT:-7184}" "$R/camera.json" </dev/null >"$R/camera.out" 2>&1 &
    echo $! > "$R/camera.pid"
}

# The touchscreen: Sovol's own arm64 programs under qemu-aarch64, root in a
# view of the printer's whole root file system. Theirs alone: the network
# (Moonraker only: they would register this printer at Sovol's), processes
# (they pkill by name) and /sys (no USB stick, no Wi-Fi)
start_screen() {
    [ -n "$SCREEN_PORT" ] && [ -d "$D/screen-root" ] && [ -d "$D/screen-hw" ] || return 0
    local S=$SIM/server/native HW=$D/screen-hw P=$R/screen
    mkdir -p "$P"
    # what the wrapper looks for the touch panel in, and the SoC's id
    printf '%s\n' 'I: Bus=0018 Vendor=dead Product=beef Version=28bb' 'N: Name="gt9xx_ts"' \
        'P: Phys=input/goodix-ts' 'S: Sysfs=/devices/virtual/input/input4' 'U: Uniq=' \
        'H: Handlers=event4 ' 'B: PROP=2' 'B: EV=b' 'B: KEY=400 0 0 0 0 0' \
        'B: ABS=265000000000000' '' > "$P/devices"
    printf '%-18s: %s\n' sunxi_platform sun50iw9 sunxi_secure normal \
        sunxi_chipid 00000000000000000000000000000000 sunxi_serial 00000000000000000000000000000000 \
        sunxi_chiptype 00007c00 sunxi_batchno 0x18230002 > "$P/sys_info"
    echo /usr/lib/libkilnpanel.so > "$P/preload"
    : > "$P/resolv.conf"
    setsid python3 "$S/m1dpanel.py" "$R" "$SCREEN_PORT" 7125 -- \
        bwrap --unshare-user --uid 0 --gid 0 --unshare-net --unshare-pid --unshare-ipc --die-with-parent \
        --bind "$D/screen-root" / --dev /dev --proc /proc --tmpfs /sys --tmpfs /run --tmpfs /tmp \
        --bind "$P/fb0" /dev/fb0 --bind "$P/touch" /dev/input/event4 \
        --ro-bind "$P/devices" /proc/bus/input/devices \
        --ro-bind "$P/sys_info" /sys/class/sunxi_info/sys_info \
        --bind "$R/thermal" /sys/class/thermal \
        --ro-bind "$P/preload" /etc/ld.so.preload --ro-bind "$P/resolv.conf" /etc/resolv.conf \
        --ro-bind "$HW/libkilnpanel.so" /usr/lib/libkilnpanel.so \
        --ro-bind "$HW/libmali.so.0" /usr/lib/libmali.so.0.20.0 --ro-bind "$HW/kiln-gpu" /usr/lib/kiln-gpu \
        --ro-bind /usr/bin/qemu-aarch64 /usr/bin/qemu-aarch64 \
        --bind "$HOMEDIR" /home/sovol \
        --ro-bind "$D/screen-root/home/sovol/moonraker-env" /home/sovol/moonraker-env \
        --bind "$R" /run/kiln --ro-bind "$S/m1dscreen/init.sh" /run/init.sh \
        --ro-bind "$S/m1dbin/systemctl" /usr/bin/systemctl --ro-bind "$S/m1dbin/sudo" /usr/bin/sudo \
        --clearenv --setenv HOME /root --setenv KILN_M1D_RUN /run/kiln \
        --setenv PATH /usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
        --chdir / bash /run/init.sh </dev/null >"$R/screen.out" 2>&1 &
    echo $! > "$R/screen.pid"
}

start_web() {
    [ -n "$WEB_PORT" ] && [ -d "$ROOT/nginx" ] || return 0
    docker rm -f "$WEB_NAME" >/dev/null 2>&1 || true
    sed "s/^\( *\)listen 80;/\1listen $WEB_PORT;/" "$ROOT/nginx/mainsail" > "$R/mainsail.conf"
    docker run -d --name "$WEB_NAME" --network host -v "$HOMEDIR/mainsail:/home/sovol/mainsail:ro" \
        -v "$R/mainsail.conf:/etc/nginx/conf.d/default.conf:ro" \
        -v "$ROOT/nginx/upstreams.conf:/etc/nginx/conf.d/upstreams.conf:ro" \
        -v "$ROOT/nginx/common_vars.conf:/etc/nginx/conf.d/common_vars.conf:ro" \
        nginx:alpine >/dev/null
}

running() { [ -e "$R/$1.pid" ] && kill -0 "$(cat "$R/$1.pid")" 2>/dev/null; }

services() {        # the stand-in systemctl's requests: "ID VERB UNIT"
    local id verb unit rc
    [ -p "$R/ctl" ] || mkfifo "$R/ctl"
    while read -r id verb unit <&3; do
        rc=0
        case "$verb $unit" in
            "is-active klipper") running host || rc=3 ;;
            "is-active moonraker") running moonraker || rc=3 ;;
            "is-active "*) running screen || rc=3 ;;
            "stop klipper") stop_klipper ;;
            "start klipper" | "restart klipper") stop_klipper; start_klipper ;;
            "stop moonraker") stop_pid moonraker ;;
            "start moonraker" | "restart moonraker") stop_pid moonraker; start_moonraker ;;
            "stop sovol_"*) stop_pid screen ;;
            "start sovol_"* | "restart sovol_"*) stop_pid screen; start_screen ;;
        esac
        echo $rc > "$R/ctl.$id.new"
        mv "$R/ctl.$id.new" "$R/ctl.$id"
    done 3<>"$R/ctl"
}

case "${1:-start}" in
    start)
        mkdir -p "$R"/{thermal,dev,tty} "$ROOT/udev" "$HOMEDIR/klippy-env" "$HOMEDIR"/printer_data/{gcodes,logs,comms}
        ln -sfn "$HOMEDIR/printer_data/comms/klippy.sock" "$R/klippy.sock"
        ln -sfn /proc/self/fd "$R/dev/fd"
        ln -sfn .host/ptmx "$R/dev/ptmx"
        for n in 0:stdin 1:stdout 2:stderr; do ln -sfn "/proc/self/fd/${n%:*}" "$R/dev/${n#*:}"; done
        ln -sfn "$HOMEDIR/printer_data/logs/klippy.log" "$R/klippy.log"
        stop_pid services
        rm -f "$R"/ctl*
        stop_klipper
        stop_pid screen moonraker reader camera
        start_reader
        start_camera
        start_klipper
        start_moonraker
        start_screen
        start_web
        mkfifo "$R/ctl"
        setsid "$0" services </dev/null >"$R/services.out" 2>&1 &
        echo $! > "$R/services.pid"
        echo "M1D on native boards: $R (klippy.sock, klippy.log), Mainsail on port $WEB_PORT"
        ;;
    services) services ;;
    stop)
        stop_pid services
        stop_klipper
        stop_pid screen moonraker reader camera
        docker rm -f "$WEB_NAME" >/dev/null 2>&1 || true
        ;;
    status)
        for n in host mcu main t0 flex nozzle feed chamber moonraker reader camera screen services; do
            if running "$n"; then echo "$n: running"
            else echo "$n: stopped"; fi
        done
        ;;
    sh)
        shift
        [ $# -gt 0 ] || set -- bash
        exec "${NS[@]}" "$@"
        ;;
    *) sed -n '2,/^set /p' "$0" | sed '$d'; exit 2 ;;
esac
