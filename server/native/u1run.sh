#!/bin/bash
# The emulated Snapmaker U1 on this machine: five native QEMU boards in
# lockstep with klippy (py/native/kiln_native.py), the relay between them
# (server/u1/relay.py) and klippy's API socket for a Moonraker.
#
# usage: u1run.sh [RUN_DIR]   env: QEMU, FW (the page's public/fw), ROOT
#        (setup.sh's root-u1-kiln, the default, or root-u1: each with its
#        own board firmware, u1-kiln-main.bin or u1-main.bin and so on), PYTHON (setup.sh's venv), PACE (1.0;
#        "" = as fast as it goes), BRIDGE (bridge.py's ws://.../kiln-bridge/:
#        the stack's Moonraker gets this klippy, moonbridge.py), MOONRAKER
#        (its http://host:port: a print's file comes from its gcodes),
#        CONTROL_PORT (7183, the tests' 7283: the page's Peripherals card
#        and power button, /u1-native/)
set -euo pipefail
SIM=$(cd "$(dirname "$0")/../.." && pwd)
R=${1:-/tmp/kiln-u1native}
Q=${QEMU:-$HOME/workspace/qemu-kiln/build/qemu-system-arm}
FW=${FW:-$SIM/public/fw}
D=/data/dev/kiln/u1native
ROOT=${ROOT:-$D/root-u1-kiln}
case $ROOT in *-kiln) K=u1-kiln HOST=snapmakeru1 ;; *) K=u1 HOST=lava ;; esac
PY=${PYTHON:-$D/venv/bin/python}
mkdir -p "$R"
rm -f "$R"/*.kb "$R"/*.kiln
HEADS=(platform-xhci-hcd.0.auto-usb-0:1.3:1.0 platform-xhci-hcd.0.auto-usb-0:1.4:1.0
       platform-xhci-hcd.0.auto-usb-0:1.2:1.0 platform-xhci-hcd.0.auto-usb-0:1.1:1.0)
B=(--board main=/dev/kiln)
for u in 0 1 2 3; do B+=(--board "e$u=/dev/serial/by-path/${HEADS[$u]}"); done
PACEARG=()
[ -n "${PACE-1.0}" ] && PACEARG=(--pace "${PACE-1.0}")
KILN_LAVA_IO_SOCKET=$R/lava_io.sock PATH=$SIM/py/u1/host/bin:$PATH \
    setsid "$PY" "$SIM/py/native/kiln_native.py" --root "$ROOT" --bridge-dir "$R" "${B[@]}" \
    --config "$ROOT/config/u1/printer.cfg" -a "$R/klippy.sock" -I "$R/printer" \
    -l "$R/klippy.log" --lava-io "$R/lava_io.sock" "${PACEARG[@]}" --hostname $HOST \
    --u1 --control-port "${CONTROL_PORT:-7183}" --keep "$R/peripherals.json" \
    ${MOONRAKER:+--moonraker "$MOONRAKER"} \
    </dev/null >"$R/host.out" 2>&1 &
echo $! > "$R/host.pid"
for n in main e0 e1 e2 e3; do
    for i in $(seq 100); do [ -f "$R/$n.kb" ] && break; sleep 0.05; done
done
QA=(-icount shift=0,sleep=off -nographic -monitor none -serial null -d unimp,guest_errors)
KILN_BRIDGE=$R/main.kb setsid "$Q" -M kiln-u1-main -kernel "$FW/$K-main.bin" "${QA[@]}" \
    -chardev socket,id=kiln,path=$R/main.kiln,server=on,wait=off -D "$R/main.log" \
    </dev/null >"$R/main.out" 2>&1 &
echo $! > "$R/main.pid"
for u in 0 1 2 3; do
    KILN_U1_UNIT=$u KILN_BRIDGE=$R/e$u.kb setsid "$Q" -M kiln-u1-head -kernel "$FW/$K-head.bin" \
        "${QA[@]}" -chardev socket,id=kiln,path=$R/e$u.kiln,server=on,wait=off -D "$R/e$u.log" \
        </dev/null >"$R/e$u.out" 2>&1 &
    echo $! > "$R/e$u.pid"
done
for n in main e0 e1 e2 e3; do
    for i in $(seq 100); do [ -S "$R/$n.kiln" ] && break; sleep 0.05; done
done
setsid python3 "$SIM/server/u1/relay.py" --lava-io "$R/lava_io.sock" "$R/main.kiln" \
    "$R/e0.kiln" "$R/e1.kiln" "$R/e2.kiln" "$R/e3.kiln" </dev/null >"$R/relay.log" 2>&1 &
echo $! > "$R/relay.pid"
if [ -n "${BRIDGE:-}" ]; then
    setsid python3 "$SIM/server/native/moonbridge.py" "$BRIDGE" "$R/klippy.sock" \
        </dev/null >"$R/moonbridge.log" 2>&1 &
    echo $! > "$R/moonbridge.pid"
fi
echo "U1 on native boards: $R (klippy.sock, printer, klippy.log)"
