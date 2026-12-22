#!/bin/sh
# USB stick for the stock host: plug a disk image into the running host
# board's USB port (qemu-xhci) and pull it out again, over QEMU's monitor
# socket (STOCK_DIR/monitor.sock). FLSun's udev rules see a real stick:
# sdX1 starts usb-mount@sdX1.service, as on the T1.
#
# usage:
#   usb.sh make IMG [SIZE_MB] [FILE|DIR ...]  an MBR stick with one FAT32
#                                            partition, the files in its root
#   usb.sh insert IMG [ro]                   plug it in (one stick at a time;
#                                            it stays in over restarts)
#   usb.sh eject                             pull it out (no unmount first,
#                                            as a user pulls a stick)
#   usb.sh status                            QEMU's USB devices
# STOCK_DIR: as for run.sh. make needs sfdisk and mtools.
set -e
cmd=${1:?usage: usb.sh make|insert|eject|status}
shift

mon() {
    python3 - "${STOCK_DIR:?set STOCK_DIR}/monitor.sock" "$@" <<'EOF'
import socket, sys
s = socket.socket(socket.AF_UNIX)
s.connect(sys.argv[1])
def until_prompt():
    b = b""
    while not b.endswith(b"(qemu) "):
        c = s.recv(4096)
        if not c:
            break
        b += c
    return b.decode(errors="replace")
until_prompt()
for c in sys.argv[2:]:
    s.sendall(c.encode() + b"\n")
    out = until_prompt().replace("(qemu) ", "").splitlines()
    # the monitor echoes the command first
    print("\n".join(l for l in out[1:] if l.strip()))
EOF
}

case $cmd in
make)
    img=${1:?image}; mb=${2:-64}
    shift; [ $# -gt 0 ] && shift
    rm -f "$img"
    truncate -s "${mb}M" "$img"
    echo 'start=2048, type=c' | sfdisk -q "$img"
    mformat -i "$img@@1M" -F -v KILNSIM ::
    for f in "$@"; do
        mcopy -s -i "$img@@1M" "$f" ::
    done
    mdir -i "$img@@1M" -/ :: | grep -v '^$' | tail -n +2
    ;;
insert)
    img=$(realpath "${1:?image}")
    ro=off; [ "${2:-}" = ro ] && ro=on
    # QEMU's option lines can't take spaces or commas in a path: plug it in
    # through a link with a plain name (standin.py does the same)
    link=$STOCK_DIR/stick-plugged.img
    ln -sfn "$img" "$link"
    out=$(mon "drive_add 0 if=none,id=stick,file=$link,format=raw,readonly=$ro" \
        "device_add usb-storage,bus=xhci.0,drive=stick,id=stick,removable=on")
    [ -n "$out" ] && echo "$out"
    case $out in *rror*|*fail*) exit 1 ;; esac
    # stays in over the printer's restarts (standin.py plugs it in again)
    python3 -c 'import json, sys; json.dump({"image": sys.argv[1], "ro": sys.argv[2]}, open(sys.argv[3], "w"))' \
        "$img" "$ro" "$STOCK_DIR/stick.json"
    ;;
eject)
    rm -f "$STOCK_DIR/stick.json"
    # device_del also deletes the drive_add drive once the guest lets go
    mon "device_del stick"
    rm -f "$STOCK_DIR/stick-plugged.img"
    ;;
status)
    mon "info usb"
    ;;
*)
    echo "usb.sh: unknown command $cmd" >&2
    exit 2
    ;;
esac
