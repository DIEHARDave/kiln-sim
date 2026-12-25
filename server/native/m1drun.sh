#!/bin/bash
# The emulated Sovol M1D on this machine: six native QEMU boards
# (qemu/hw/arm/kiln_m1d.c) in lockstep with Sovol's klippy
# (py/native/kiln_native.py --m1d), which sees the printer's own paths
# (/home/sovol, /usr/local/etc) in a mount namespace (bubblewrap).
#
# usage: m1drun.sh [RUN_DIR]   env: D (setup's directory), QEMU, FW (the
#        boards' firmware: mcu.bin ...), PACE (1.0; "" = as fast as it
#        goes), QUANTUM, CONTROL_PORT (7184: /state, /peripherals)
# stop:  m1drun.sh stop [RUN_DIR]
set -euo pipefail
SIM=$(cd "$(dirname "$0")/../.." && pwd)
D=${D:-/data/dev/m1d/run}
if [ "${1:-}" = stop ]; then
    R=${2:-$D/r}
    for p in "$R"/*.pid; do
        [ -e "$p" ] || continue
        pkill -P "$(cat "$p")" 2>/dev/null || true      # (klippy, in bwrap)
        kill -9 "$(cat "$p")" 2>/dev/null || true   # (a parked board hears no less)
        rm -f "$p"
    done
    exit 0
fi
R=${1:-$D/r}
Q=${QEMU:-/data/dev/m1d/qemu-kiln/build/qemu-system-arm}
FW=${FW:-/data/dev/m1d/fw}
ROOT=$D/root
mkdir -p "$R" "$ROOT/home/sovol/printer_data/gcodes" "$ROOT/home/sovol/printer_data/logs"
# the SoC's temperature sensor (Sovol's [temperature_sensor Host_temp])
mkdir -p "$R/thermal/thermal_zone0"
echo 45000 > "$R/thermal/thermal_zone0/temp"
rm -f "$R"/*.kb "$R"/*.kiln "$R"/klippy.log
# board, machine, firmware, and the core's speed (icount's shift: 2^n ns an
# instruction, about what a 168 MHz M4 and a 72 MHz M3 take)
BOARDS=(mcu:mcu:mcu:3 main:main:main_mcu:3 t0:t0:extruder_mcu:4 flex:flex:flexible_extruder_mcu:4
        nozzle:nozzle:nozzle_heater_mcu:4 feed:feed:auxiliary_feed_mcu:4)
B=()
for b in "${BOARDS[@]}"; do B+=(--board "${b%%:*}=/none/${b%%:*}"); done
PACEARG=()
[ -n "${PACE-1.0}" ] && PACEARG=(--pace "${PACE-1.0}")
setsid bwrap --dev-bind / / --tmpfs /home --bind "$ROOT/home/sovol" /home/sovol \
    --bind "$ROOT/stock/usr/local/etc" /usr/local/etc --bind "$R/thermal" /sys/class/thermal \
    "$D/venv/bin/python" "$SIM/py/native/kiln_native.py" --root "$ROOT" --bridge-dir "$R" \
    "${B[@]}" --config /home/sovol/printer_data/config/printer.cfg \
    -a "$R/klippy.sock" -I "$R/printer" -l "$R/klippy.log" "${PACEARG[@]}" --m1d \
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
echo "M1D on native boards: $R (klippy.sock, printer, klippy.log)"
