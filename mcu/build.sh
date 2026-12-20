#!/bin/bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Klipper's MCU code in WebAssembly, one module per Creator 5 board
# (src/mcu/wasm/<board>.mjs/.wasm/.dict): Kiln OS's Klipper firmware tree
# (with its MCU patches) and this repo's board layer (mcu/board/: a
# virtual clock, serial queues, pin events, Kiln's step glue on simulated
# power stages, the frequency counter on a simulated input) in place of
# the chip. Each board's options (clock, MCU name, the WANT_* features,
# edge optimization, PWM_MAX, the step glue, the frequency counter) come
# from Kiln's own build config and the real board's dictionary, so the
# simulated board answers klippy with the real one's command set
# (mcu/check_dicts.py compares them).
#
# usage: [KILN=<Kiln OS checkout>] mcu/build.sh [board...]
#   boards: main eboard heater (default: all). KILN defaults to
#   ~/workspace/kiln-c5-dl: firmware/builds/klipper-mainline (its patched
#   Klipper tree, never written to: linked into build/mcu/<board>/tree),
#   klipper/mcu-configs, klipper/creator5/motor, firmware/builds/creator5.
#   Needs gcc (Klipper's own build makes the command tables and the data
#   dictionary) and emcc (Emscripten 4.x).
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
KILN=${KILN:-$HOME/workspace/kiln-c5-dl}
KLIPPER=$KILN/firmware/builds/klipper-mainline
MOTOR=$KILN/klipper/creator5/motor
DICTS=$(ls -d "$KILN"/firmware/builds/creator5/v*/ | sort -V | tail -1)
DEST=$HERE/../src/mcu/wasm
BOARDS=("$@")
[ ${#BOARDS[@]} -gt 0 ] || BOARDS=(main eboard heater)
declare -A KCONF=([main]=creator5-mainboard-stageb [eboard]=creator5-eboard [heater]=creator5-heaterboard)
declare -A DICT=([main]=mainboard-stageb [eboard]=eboard [heater]=heaterboard)
mkdir -p "$DEST"

build_board() {
    local b=$1 W=$HERE/../build/mcu/$1
    local kconf=$KILN/klipper/mcu-configs/${KCONF[$b]}.mainline.config
    local dict=$DICTS/${DICT[$b]}.dict
    rm -rf "${W:?}"
    mkdir -p "$W/tree"
    (cd "$KLIPPER" && git ls-files) | while read -r f; do
        mkdir -p "$W/tree/$(dirname "$f")"
        ln -s "$KLIPPER/$f" "$W/tree/$f"
    done
    rm -f "$W/tree/src/simulator/"*
    cp "$HERE"/board/*.c "$HERE"/board/*.h "$HERE/board/Kconfig" "$HERE/board/Makefile" "$W/tree/src/simulator/"
    python3 "$HERE/gen_board.py" "$dict" > "$W/tree/src/simulator/board_dict.c"
    mkdir -p "$W/tree/src/stepglue"
    for f in stepglue/stepglue.c stepglue/stepglue_klipper.c stagec/stagec.c \
             stepglue/stepglue.h stepglue/stepglue_hw.h stepglue/stepglue_klipper.h \
             stepglue/stepglue_foc.h stagec/stagec.h stagec/stagec_foc.h; do
        ln -s "$MOTOR/$f" "$W/tree/src/stepglue/$(basename "$f")"
    done
    # The board's Kconfig: the simulator target with the real board's
    # settings and features
    {
        echo "CONFIG_LOW_LEVEL_OPTIONS=y"
        echo "CONFIG_MACH_SIMU=y"
        grep -E '^CONFIG_(MCU|CLOCK_FREQ|SERIAL_BAUD|WANT_[A-Z0-9_]+|NEED_[A-Z0-9_]+|INLINE_STEPPER_HACK)=|^# CONFIG_(WANT|NEED)_[A-Z0-9_]+ is not set' "$kconf"
        # A chip whose real build shows Klipper's optional-features menu
        # (N32G45x, small flash): what it leaves out stays out here
        if grep -qE '^CONFIG_(MACH_N32G455|MACH_N32G430|HAVE_LIMITED_CODE_SIZE)=y' "$kconf"; then
            echo "CONFIG_SIM_OPTIONAL_FEATURES=y"
            local opt
            for opt in $(grep -ohE '^config (WANT|NEED)_[A-Z0-9_]+' "$KLIPPER/src/Kconfig" | cut -d' ' -f2 | sort -u); do
                grep -qE "^CONFIG_$opt=y|^# CONFIG_$opt is not set" "$kconf" || echo "# CONFIG_$opt is not set"
            done
        fi
        grep -q '^CONFIG_HAVE_STEPPER_OPTIMIZED_BOTH_EDGE=y' "$kconf" && echo "CONFIG_SIM_OPTIMIZED_EDGE=y"
        grep -q '^CONFIG_GD32H7_CREATOR5_MOTORS=y' "$kconf" && echo "CONFIG_SIM_C5_MOTORS=y"
        grep -q '^CONFIG_STM32_FREQCOUNT=y' "$kconf" && echo "CONFIG_SIM_FREQCOUNT=y"
        # The real chip's SPI and I2C (the GD32H7 port has neither)
        python3 -c "import json,sys; 'spi_bus' in json.load(open(sys.argv[1]))['enumerations'] and print('CONFIG_SIM_SPI_I2C=y')" "$dict"
        python3 -c "import json,sys; v=json.load(open(sys.argv[1]))['config'].get('PWM_MAX'); v and print('CONFIG_SIM_PWM_MAX=%d' % v)" "$dict"
    } > "$W/.config"
    make -s -C "$W/tree" KCONFIG_CONFIG="$W/.config" OUT="$W/native/" olddefconfig >/dev/null
    make -s -C "$W/tree" KCONFIG_CONFIG="$W/.config" OUT="$W/native/" -j16 >/dev/null
    test -f "$W/native/compile_time_request.c" -a -f "$W/native/klipper.dict"

    # The same sources, with emcc
    local extra=""
    grep -q '^CONFIG_SIM_C5_MOTORS=y' "$W/.config" && \
        extra="-I$W/tree/src/stepglue -DSTEPGLUE_VPIN_BASE=192 -DSTEPGLUE_STAGEC=1"
    local CFLAGS="-std=gnu11 -O2 -Wall -Wno-unused-function -ffunction-sections -fdata-sections
 -fno-delete-null-pointer-checks -I$W/native/ -I$W/tree/src -I$W/native/board-generic/ $extra"
    mkdir -p "$W/wasm"
    local objs=() o rel src obj
    while read -r o; do
        rel=${o#"$W/native/"}
        src=$W/tree/${rel%.o}.c
        obj=$W/wasm/$(echo "$rel" | tr / _)
        # shellcheck disable=SC2086
        emcc $CFLAGS -c "$src" -o "$obj" &
        objs+=("$obj")
    done < <(find "$W/native/src" -name '*.o' | sort)
    wait
    # shellcheck disable=SC2086
    emcc $CFLAGS -c "$W/native/compile_time_request.c" -o "$W/wasm/ctr.o"
    local exports=_wasm_main,_wasm_grant,_wasm_now,_wasm_rx,_wasm_tx,_wasm_events,_wasm_events_lost,_wasm_set_input,_wasm_set_adc,_wasm_get_output,_malloc,_free
    grep -q '^CONFIG_SIM_C5_MOTORS=y' "$W/.config" && exports+=,_wasm_motor_position,_wasm_motor_on
    grep -q '^CONFIG_SIM_FREQCOUNT=y' "$W/.config" && exports+=,_wasm_set_freq
    emcc -O2 "${objs[@]}" "$W/wasm/ctr.o" \
        -sASYNCIFY -sMODULARIZE -sEXPORT_ES6 -sEXPORT_NAME=createKlipperMcu \
        -sENVIRONMENT=web,worker,node -sALLOW_MEMORY_GROWTH -sSTACK_SIZE=262144 \
        -sEXPORTED_FUNCTIONS=$exports \
        -sEXPORTED_RUNTIME_METHODS=HEAPU8,HEAPF64,ccall \
        -o "$DEST/$b.mjs"
    cp "$W/native/klipper.dict" "$DEST/$b.dict"
    echo "$b: Kiln $(git -C "$KILN" rev-parse --short HEAD), Klipper $(git -C "$KLIPPER" describe --always --tags 2>/dev/null), real dict $(basename "$DICTS")/${DICT[$b]}.dict, emcc $(emcc --version | head -1 | sed 's/.*) //')" >> "$DEST/BUILD.txt.new"
}

rm -f "$DEST/BUILD.txt.new"
for b in "${BOARDS[@]}"; do
    echo "== $b"
    build_board "$b"
done
mv "$DEST/BUILD.txt.new" "$DEST/BUILD.txt"
python3 "$HERE/check_dicts.py" "$DICTS" "$DEST" "${BOARDS[@]}"
ls -la "$DEST"
