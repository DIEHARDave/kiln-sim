#!/bin/bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Kiln simulator: the firmware the U1's VM starts with. Any U1 .bin does
# (Snapmaker's, Kiln OS's, another modified firmware's): what is installed
# before an upgrade is tested. The files stay out of the repo.
#
#   firmware.sh add FILE.bin [NAME]   take a .bin (NAME default: its file name)
#   firmware.sh list                  the ones here
#   firmware.sh remove NAME
#
# then:  RESET=1 U1S_BIN=NAME ./run-klippy.sh     (or run.sh)
#        ./update-test.sh OTHER.bin               the upgrade
#
# U1S_BIN takes a .bin file too, added on the way. Kept in U1S_FW (default
# /data/dev/u1-firmware), each unpacked by u1bin.py: boot.img, rootfs.img
# for the eMMC, and the boards' firmware (u1-main.bin, u1-head.bin).
#
# Sourced by run.sh and run-klippy.sh, it turns U1S_BIN into U1S_EMMC and FW.
U1S_FW="${U1S_FW:-/data/dev/u1-firmware}"

fw_add() {   # FILE.bin [NAME] -> prints NAME
    local bin name sum d t
    bin="$(realpath "$1")"
    name="${2:-$(basename "$bin" .bin)}"
    case $name in ''|.*|*/*) echo "not a name: $name" >&2; return 1 ;; esac
    d="$U1S_FW/$name"
    sum="$(sha256sum < "$bin" | cut -d' ' -f1)"
    if [ -d "$d" ]; then
        [ "$(cat "$d/sha256" 2>/dev/null)" = "$sum" ] && { echo "$name"; return 0; }
        echo "$name is another file already: give this one a name (or firmware.sh remove $name)" >&2
        return 1
    fi
    mkdir -p "$U1S_FW"
    t="$(mktemp -d "$U1S_FW/.new.XXXXXX")"
    if ! python3 "$(dirname "${BASH_SOURCE[0]}")/u1bin.py" unpack "$bin" "$t/x" >&2; then
        rm -rf "${t:?}"
        return 1
    fi
    for f in boot.img rootfs.img misc.img at32f403a.bin at32f415.bin; do
        [ -f "$t/x/$f" ] || { echo "no $f in $bin" >&2; rm -rf "${t:?}"; return 1; }
    done
    ln -s at32f403a.bin "$t/x/u1-main.bin"
    ln -s at32f415.bin "$t/x/u1-head.bin"
    echo "$sum" > "$t/x/sha256"
    mv "$t/x" "$d"
    rmdir "$t"
    echo "$name"
}

# U1S_BIN for the scripts that start the VM
fw_use() {
    [ -n "$U1S_BIN" ] || return 0
    [ ! -f "$U1S_BIN" ] || U1S_BIN="$(fw_add "$U1S_BIN")" || return 1
    [ -f "$U1S_FW/$U1S_BIN/sha256" ] || { echo "no firmware $U1S_BIN (firmware.sh list)" >&2; return 1; }
    U1S_EMMC="$U1S_FW/$U1S_BIN"
    FW="$U1S_EMMC"
    export U1S_BIN U1S_EMMC FW
    # the eMMC image was made from one firmware: another needs a new one
    local was
    was="$(cat "$U1S_DIR/emmc.from" 2>/dev/null || true)"
    if [ -z "$RESET" ] && [ -f "$U1S_DIR/emmc.img" ] && [ "$was" != "$U1S_BIN" ]; then
        echo "$U1S_DIR/emmc.img started as ${was:-another firmware}: RESET=1 makes it anew from $U1S_BIN" >&2
        return 1
    fi
    mkdir -p "$U1S_DIR"
    echo "$U1S_BIN" > "$U1S_DIR/emmc.from"
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
    set -e
    case "$1" in
    add) fw_add "${2:?FILE.bin}" "$3" ;;
    list)
        for d in "$U1S_FW"/*/; do
            [ -f "$d/manifest.json" ] || continue
            printf '%s\t%s\n' "$(basename "$d")" \
                "$(python3 -c 'import json,sys; m=json.load(open(sys.argv[1])); print(m["version"], m["build_date"])' "$d/manifest.json")"
        done ;;
    remove) [ -f "$U1S_FW/${2:?NAME}/sha256" ] && rm -rf "${U1S_FW:?}/${2:?}" ;;
    *) sed -n '3,20s/^# \{0,1\}//p' "$0"; exit 1 ;;
    esac
fi
