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
FW=${FW:-$SIM/public/fw}
export U1S_DIR=${U1S_DIR:-/data/dev/u1-vmk}
export U1S_MR_PORT=${U1S_MR_PORT:-7525}
export U1S_SSH=${U1S_SSH:-7423}
export U1S_KLIPPY=1 CONTROL_PORT
# Emulated, the SoC is about 5 times slower than the RK3562: the whole
# printer runs at 1/5 of wall time (run.sh, U1S_TIMESCALE), and so the
# host is as fast as the real one for klippy.  1 = wall time.
export U1S_TIMESCALE=${U1S_TIMESCALE:-5}
PACE=$(python3 -c "print(${PACE:-1.0} / $U1S_TIMESCALE)")
R="$U1S_DIR/boards"
mkdir -p "$R"
rm -f "$R"/*.kb "$R"/*.kiln
PIDS=()
stop() {
    for p in "${PIDS[@]}"; do kill -9 "$p" 2>/dev/null || true; done
}
trap stop EXIT
python3 "$HERE/u1link.py" --bridge-dir "$R" --vm-dir "$U1S_DIR" --pace "$PACE" \
    --keep "$R/peripherals.json" ${CONTROL_PORT:+--control-port "$CONTROL_PORT"} \
    </dev/null >"$R/u1link.log" 2>&1 &
PIDS+=($!)
for n in main e0 e1 e2 e3; do
    for i in $(seq 100); do [ -f "$R/$n.kb" ] && break; sleep 0.05; done
done
QA=(-icount shift=0,sleep=off -nographic -monitor none -serial null -d unimp,guest_errors)
board() {   # name machine kernel [env...]
    local n=$1 m=$2 k=$3
    shift 3
    env "$@" KILN_BRIDGE="$R/$n.kb" "$Q" -M "$m" -kernel "$k" "${QA[@]}" \
        -chardev "socket,id=kiln,path=$R/$n.kiln,server=on,wait=on" -D "$R/$n.log" \
        </dev/null >"$R/$n.out" 2>&1 &
    PIDS+=($!)
}
# the relay first, and each board waits for it: the main board says where
# the filament is as it starts (peripherals.json), and says it once
python3 "$SIM/server/u1/relay.py" --lava-io "$R/lava_io.sock" "$R/main.kiln" \
    "$R/e0.kiln" "$R/e1.kiln" "$R/e2.kiln" "$R/e3.kiln" </dev/null >"$R/relay.log" 2>&1 &
PIDS+=($!)
board main kiln-u1-main "$FW/u1-main.bin"
for u in 0 1 2 3; do
    board "e$u" kiln-u1-head "$FW/u1-head.bin" KILN_U1_UNIT=$u
done
for n in main e0 e1 e2 e3; do
    for i in $(seq 100); do [ -S "$R/$n.kiln" ] && break; sleep 0.05; done
done
echo "boards, link, relay: ${PIDS[*]} ($R)"
"$HERE/run.sh"
