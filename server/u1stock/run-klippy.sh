#!/bin/bash
# Kiln simulator: klippy in the U1's SoC VM. Snapmaker's stock system on the
# QEMU virt board (run.sh) runs its own klippy and Moonraker, unchanged, on
# the emulated boards: five native QEMUs here (the main board and heads
# e0-e3, kiln_u1.c) in lockstep, u1link.py holding their clock to the wall's
# as a real MCU's is, and joining their serial lines to the VM's virtio
# console ports:
#
#   main board  main.kb ── mcu0.sock ── hvc0 = /dev/ttyS6 (klippy's [mcu])
#   head e0-e3  e0-3.kb ── mcu1-4.sock ── hvc1-4 = the hub's USB ports
#                                        1.3 1.4 1.2 1.1
#
# server/u1/relay.py carries the physical world between the boards (docks,
# gap, filament switches, extrusion), as for kiln_native.py's klippy; the
# page's Peripherals card reaches them through u1link.py's controls.
# The VM's lava_io is Snapmaker's (no supplies switched from the VM yet).
#
# Env: QEMU (qemu-system-arm with the kiln boards), FW (u1-main.bin,
# u1-head.bin; default the page's public/fw), U1S_DIR (default
# /data/dev/u1-vmk), U1S_MR_PORT (7525), U1S_SSH (7423), PACE (1.0, of the
# VM's time), U1S_TIMESCALE (5),
# CONTROL_PORT (the Peripherals card's; none by default), and run.sh's
# (RESET=1 ...).
set -e
HERE="$(cd "$(dirname "$0")" && pwd)"
SIM="$(cd "$HERE/../.." && pwd)"
Q=${QEMU:-$HOME/workspace/qemu-kiln/build/qemu-system-arm}
export U1S_DIR=${U1S_DIR:-/data/dev/u1-vmk}
# U1S_BIN: the VM starts with that .bin, the boards with its firmware
. "$HERE/firmware.sh"
[ "$1" = --between-boots ] || fw_use
FW=${FW:-$SIM/public/fw}
export U1S_MR_PORT=${U1S_MR_PORT:-7525}
export U1S_SSH=${U1S_SSH:-7423}
export U1S_KLIPPY=1 CONTROL_PORT
# Emulated, the SoC is about 5 times slower than the RK3562: the whole
# printer runs at 1/5 of wall time (run.sh, U1S_TIMESCALE), and so the
# host is as fast as the real one for klippy.  1 = wall time.
export U1S_TIMESCALE=${U1S_TIMESCALE:-5}
PACE_VM=${PACE:-1.0}
PACE=$(python3 -c "print($PACE_VM / $U1S_TIMESCALE)")
R="$U1S_DIR/boards"
mkdir -p "$R/flash"

stop_boards() {
    [ ! -f "$R/pids" ] || for p in $(cat "$R/pids"); do
        # (still ours: the file may be from before a restart of this machine;
        # a board parked in lockstep ignores SIGTERM)
        tr "\\0" " " 2>/dev/null < "/proc/$p/cmdline" | grep -qF "$R" && kill -9 "$p" 2>/dev/null || true
    done
    rm -f "$R/pids"
}

# the boards, their link and the world, on what is in $R/flash
start_boards() {
    rm -f "$R"/*.kb "$R"/*.kiln
    setsid python3 "$HERE/u1link.py" --bridge-dir "$R" --vm-dir "$U1S_DIR" --pace "$PACE" \
        --keep "$R/peripherals.json" ${CONTROL_PORT:+--control-port "$CONTROL_PORT"} \
        </dev/null >>"$R/u1link.log" 2>&1 &
    echo $! >> "$R/pids"
    for n in main e0 e1 e2 e3; do
        for i in $(seq 100); do [ -f "$R/$n.kb" ] && break; sleep 0.05; done
    done
    # the relay first, and each board waits for it: the main board says where
    # the filament is as it starts (peripherals.json), and says it once
    setsid python3 "$SIM/server/u1/relay.py" --lava-io "$R/lava_io.sock" "$R/main.kiln" \
        "$R/e0.kiln" "$R/e1.kiln" "$R/e2.kiln" "$R/e3.kiln" </dev/null >"$R/relay.log" 2>&1 &
    echo $! >> "$R/pids"
    board main kiln-u1-main
    for u in 0 1 2 3; do
        board "e$u" kiln-u1-head KILN_U1_UNIT=$u
    done
    for n in main e0 e1 e2 e3; do
        for i in $(seq 100); do [ -S "$R/$n.kiln" ] && break; sleep 0.05; done
    done
    echo "boards, link, relay: $(tr '\n' ' ' < "$R/pids")($R)"
}
QA=(-icount shift=0,sleep=off -nographic -monitor none -serial null -d unimp,guest_errors)
board() {   # name machine [env...]
    local n=$1 m=$2
    shift 2
    env "$@" KILN_BRIDGE="$R/$n.kb" setsid "$Q" -M "$m" -kernel "$R/flash/$n" "${QA[@]}" \
        -chardev "socket,id=kiln,path=$R/$n.kiln,server=on,wait=on" -D "$R/$n.log" \
        </dev/null >"$R/$n.out" 2>&1 &
    echo $! >> "$R/pids"
}

# What the last run of the VM flashed, on the boards before the next
# (u1boot.py runs this between boots): an updater writes the boards' stand-in
# flash (mcu/u1mcu.py: /oem/sim/mcu; or mcu/usbboards.py, U1S_BOARDS), and
# the boards klippy talks to are other processes. They start again at every
# boot, flashed or not: a system switches their supplies off and on as it
# starts (lava_io, which doesn't reach them here), and a board that had shut
# down would stay so.
if [ "$1" = --between-boots ]; then
    new=
    for n in main e0 e1 e2 e3; do
        t="$R/flash/$n.new"
        rm -f "$t"
        if [ -n "$U1S_BOARDS" ]; then
            [ ! -f "$U1S_BOARDS/$n" ] || cp "$U1S_BOARDS/$n" "$t"
        else
            debugfs -R "dump /sim/mcu/$n $t" "$U1S_DIR/emmc.img?offset=$((0x156000 * 512))" >/dev/null 2>&1 || true
        fi
        [ -s "$t" ] || { rm -f "$t"; continue; }
        python3 - "$t" <<'PY'
import sys
b = open(sys.argv[1], 'rb').read().rstrip(b'\xff')
open(sys.argv[1], 'wb').write(b + b'\xff' * (-len(b) % 4))
PY
        python3 - "$t" "$R/flash/$n" <<'PY' || new="$new $n"
import sys
a, b = (open(f, 'rb').read().rstrip(b'\xff') for f in sys.argv[1:])
sys.exit(a != b)
PY
        mv "$t" "$R/flash/$n"
    done
    # Snapmaker's system next: its overlay, with the sim's files
    [ "$U1S_NEXT" != snapmaker ] ||
        CLEAR=1 "$HERE/oem-files.sh" "$U1S_DIR/emmc.img" $((0x156000 * 512))
    [ -z "$new" ] || echo "boards flashed by the last run:$new"
    stop_boards
    start_boards
    exit 0
fi

# says when this machine itself ran slow: klippy's timing faults then are its
python3 "$HERE/hostwatch.py" --log "$U1S_DIR/hostwatch.log" </dev/null >/dev/null 2>&1 &
HOSTWATCH=$!
trap 'kill $HOSTWATCH 2>/dev/null; stop_boards' EXIT
stop_boards
: > "$R/u1link.log"
if [ -n "$RESET" ] || [ ! -f "$R/flash/main" ] || [ -z "$U1S_EMMC" ]; then
    cp "$FW/u1-main.bin" "$R/flash/main"
    for u in 0 1 2 3; do cp "$FW/u1-head.bin" "$R/flash/e$u"; done
fi
start_boards
export FW
PACE=$PACE_VM U1S_ON_BOOT="$HERE/run-klippy.sh --between-boots" "$HERE/run.sh"
