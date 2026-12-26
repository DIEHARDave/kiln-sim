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
#   boards: main eboard heater adxl (default: all). adxl: the FLSun V400's
#   accelerometer, a USB board (STM32F103) that is only an ADXL345: Kiln
#   has no build of it, so its config and the dictionary of a native build
#   of that config on the same Klipper tree are here (mcu/configs/). KILN defaults to
#   ~/workspace/kiln-c5-dl: firmware/builds/klipper-mainline (its patched
#   Klipper tree, never written to: linked into build/mcu/<board>/tree),
#   klipper/mcu-configs, klipper/creator5/motor, firmware/builds/creator5,
#   firmware/builds/simplefoc (SimpleFOC, pinned: Kiln's
#   tools/fetch_simplefoc.sh; SIMPLEFOC= for another).
#   Needs gcc (Klipper's own build makes the command tables and the data
#   dictionary) and emcc (Emscripten 4.x).
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
KILN=${KILN:-$HOME/workspace/kiln-c5-dl}
KLIPPER=$KILN/firmware/builds/klipper-mainline
MOTOR=$KILN/klipper/creator5/motor
SIMPLEFOC=${SIMPLEFOC:-$KILN/firmware/builds/simplefoc}
# The real boards' dictionaries from the same Klipper revision as the tree
DICTS=$KILN/firmware/builds/creator5/$(git -C "$KLIPPER" describe --tags --always)
[ -d "$DICTS" ] || { echo "no real build for $(basename "$DICTS") in $(dirname "$DICTS")" >&2; exit 1; }
DEST=$HERE/../src/mcu/wasm
BOARDS=("$@")
[ ${#BOARDS[@]} -gt 0 ] || BOARDS=(main eboard heater adxl)
declare -A KCONF=([main]=creator5-mainboard-stageb [eboard]=creator5-eboard [heater]=creator5-heaterboard [adxl]=flsunv400-adxl)
declare -A DICT=([main]=mainboard-stageb [eboard]=eboard [heater]=heaterboard [adxl]=flsunv400-adxl)
mkdir -p "$DEST"

# One board's WebAssembly module from its native build's sources: board,
# build dir, variant (one; the main board's demo or foc), C flags
link_variant() {
    local b=$1 W=$2 v=$3 CFLAGS=$4
    local VW=$W/wasm-$v name=$b vflags=""
    [ "$v" = foc ] && name=$b-foc
    [ "$v" = demo ] && vflags="-DSIM_CONTROL_HZ=2000"
    mkdir -p "$VW"
    local objs=() o rel src obj
    while read -r o; do
        rel=${o#"$W/native/"}
        src=$W/tree/${rel%.o}.c
        obj=$VW/$(echo "$rel" | tr / _)
        # sched.c: run_tasks kept out of sched_main, whose setjmp makes
        # Emscripten send every call in it through JS (invoke_*): the
        # scheduler's loop then calls irq_wait and irq_poll directly
        local fl=""
        [ "$rel" = src/sched.o ] && fl=-fno-inline
        # the demo: the glue's stage C calls to sim_demo.c's (only here)
        [ "$v" = demo ] && [ "$rel" = src/stepglue/stepglue.o ] && \
            fl="-Dstagec_create=sim_demo_stagec_create -Dstagec_run=sim_demo_stagec_run -Dstagec_voltage=sim_demo_stagec_voltage"
        # shellcheck disable=SC2086
        emcc $CFLAGS $vflags $fl -c "$src" -o "$obj" &
        objs+=("$obj")
    done < <(find "$W/native/src" -name '*.o' | sort)
    # The main board's motors. The demo: sim_demo.c. Else the C++: Kiln's
    # SimpleFOC side of the step glue, SimpleFOC itself (pinned and
    # patched, firmware/builds/simplefoc: Kiln's tools/fetch_simplefoc.sh)
    # with Kiln's Arduino shim, as Kiln's firmware.mk builds them, and the
    # motor model
    if [ "$v" = demo ]; then
        # shellcheck disable=SC2086
        emcc $CFLAGS $vflags -I$HERE/board -c "$HERE/board/sim_demo.c" -o "$VW/sim_demo.o" &
        objs+=("$VW/sim_demo.o")
    elif [ "$v" = foc ]; then
        local FOC=$SIMPLEFOC/Arduino-FOC/src DRV=$SIMPLEFOC/Arduino-FOC-drivers/src
        local CXXFLAGS="-std=c++17 -O2 -fno-exceptions -fno-rtti -fno-threadsafe-statics
 -DSIMPLEFOC_DISABLE_DEBUG -I$MOTOR/shim -I$FOC -I$DRV -I$MOTOR/stepglue -I$MOTOR/stagec
 -I$MOTOR/sim -I$HERE/board"
        for src in "$FOC"/common/base_classes/FOCMotor.cpp "$FOC"/common/base_classes/CurrentSense.cpp \
                   "$FOC"/common/base_classes/Sensor.cpp "$FOC"/common/foc_utils.cpp \
                   "$FOC"/common/lowpass_filter.cpp "$FOC"/common/pid.cpp "$FOC"/common/time_utils.cpp \
                   "$FOC"/communication/SimpleFOCDebug.cpp "$FOC"/StepperMotor.cpp \
                   "$FOC"/drivers/StepperDriver4PWM.cpp "$FOC"/current_sense/GenericCurrentSense.cpp \
                   "$FOC"/sensors/GenericSensor.cpp \
                   "$DRV"/encoders/MXLEMMING_observer/MXLEMMINGObserverSensor.cpp \
                   "$MOTOR"/shim/arduino_shim.cpp "$MOTOR"/stepglue/stepglue_foc.cpp \
                   "$MOTOR"/stagec/stagec_foc.cpp "$MOTOR"/sim/hybrid_stepper.cpp \
                   "$HERE"/board/sim_plant.cpp; do
            obj=$VW/cxx_$(basename "${src%.cpp}").o
            # shellcheck disable=SC2086
            em++ $CXXFLAGS -c "$src" -o "$obj" &
            objs+=("$obj")
        done
    fi
    wait
    # shellcheck disable=SC2086
    emcc $CFLAGS -c "$W/native/compile_time_request.c" -o "$VW/ctr.o"
    local exports=_wasm_main,_wasm_grant,_wasm_now,_wasm_rx,_wasm_tx,_wasm_events,_wasm_events_lost,_wasm_set_input,_wasm_set_adc,_wasm_get_output,_malloc,_free
    grep -q '^CONFIG_SIM_C5_MOTORS=y' "$W/.config" && exports+=,_wasm_motor_position,_wasm_motor_on,_wasm_motor_angle,_wasm_plant_model
    grep -q '^CONFIG_SIM_FREQCOUNT=y' "$W/.config" && exports+=,_wasm_set_freq
    grep -q '^CONFIG_SIM_ADXL345=y' "$W/.config" && exports+=,_wasm_set_accel
    # Asyncify: only the scheduler's path to irq_wait (the one place a board
    # waits for the host) and command_reset unwind; the timer code (the
    # motor control) needs no instrumentation
    local noasync="['irq_poll','timer_dispatch_many','sched_timer_dispatch','*_event','FOCMotor::*','StepperMotor::*','Sensor::*','GenericSensor::*','MXLEMMINGObserverSensor::*','GenericCurrentSense::*','StepperDriver4PWM::*','stagec_*','stepglue_*','trsync_*','trigger_analog_update']"
    # shellcheck disable=SC2086
    em++ -O2 ${MCU_LDFLAGS:-} "${objs[@]}" "$VW/ctr.o" \
        -sASYNCIFY "-sASYNCIFY_REMOVE=$noasync" -sMODULARIZE -sEXPORT_ES6 -sEXPORT_NAME=createKlipperMcu \
        -sENVIRONMENT=web,worker,node -sALLOW_MEMORY_GROWTH -sSTACK_SIZE=262144 \
        -sEXPORTED_FUNCTIONS=$exports \
        -sEXPORTED_RUNTIME_METHODS=HEAPU8,HEAPF64,ccall \
        -o "$DEST/$name.mjs"
}

build_board() {
    local b=$1 W=$HERE/../build/mcu/$1
    local kconf=$KILN/klipper/mcu-configs/${KCONF[$b]}.mainline.config
    local dict=$DICTS/${DICT[$b]}.dict
    # a board Kiln has no build of: its config and dictionary from here
    if [ -f "$HERE/configs/${KCONF[$b]}.config" ]; then
        kconf=$HERE/configs/${KCONF[$b]}.config
        dict=$HERE/configs/${DICT[$b]}.dict
    fi
    rm -rf "${W:?}"
    mkdir -p "$W/tree"
    (cd "$KLIPPER" && git ls-files) | while read -r f; do
        mkdir -p "$W/tree/$(dirname "$f")"
        ln -s "$KLIPPER/$f" "$W/tree/$f"
    done
    rm -f "$W/tree/src/simulator/"*
    # the TMC drivers' UART: a driver that answers (board/tmcuart.c)
    rm "$W/tree/src/tmcuart.c"
    cp "$HERE/board/tmcuart.c" "$W/tree/src/tmcuart.c"
    cp "$HERE"/board/*.c "$HERE"/board/*.h "$HERE/board/Kconfig" "$HERE/board/Makefile" "$W/tree/src/simulator/"
    rm "$W/tree/src/simulator/tmcuart.c"
    python3 "$HERE/gen_board.py" "$dict" > "$W/tree/src/simulator/board_dict.c"
    mkdir -p "$W/tree/src/stepglue"
    # the demo maps these calls of the glue (sim_demo.c): they must be there
    local fn
    for fn in stagec_create stagec_run stagec_voltage; do
        grep -q "$fn(ch, " "$MOTOR/stepglue/stepglue.c" || { echo "stepglue.c no longer calls $fn" >&2; exit 1; }
    done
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
        # the accelerometer board: the chip on its SPI bus (sim_adxl345.c)
        [ "$b" = adxl ] && echo "CONFIG_SIM_ADXL345=y"
    } > "$W/.config"
    make -s -C "$W/tree" KCONFIG_CONFIG="$W/.config" OUT="$W/native/" olddefconfig >/dev/null
    # Klipper's build up to its command tables and dictionary (no link: the
    # C++ side is linked with emcc below)
    make -s -C "$W/tree" KCONFIG_CONFIG="$W/.config" OUT="$W/native/" -j16 \
        "$W/native/compile_time_request.o" >/dev/null
    test -f "$W/native/compile_time_request.c" -a -f "$W/native/klipper.dict"

    # The same sources, with emcc
    local extra=""
    grep -q '^CONFIG_SIM_C5_MOTORS=y' "$W/.config" && \
        extra="-I$W/tree/src/stepglue -DSTEPGLUE_VPIN_BASE=192 -DSTEPGLUE_STAGEC=1"
    local CFLAGS="-std=gnu11 -O2 -Wall -Wno-unused-function -ffunction-sections -fdata-sections
 -fno-delete-null-pointer-checks -Wno-unknown-attributes -I$W/native/ -I$W/tree/src -I$W/native/board-generic/ $extra"
    # The main board twice: main (the demo: Kiln's glue at 2 kHz on ideal
    # motors, sim_demo.c) and main-foc (SimpleFOC, stage C and the motor
    # model, the real board's control path); the others once
    local variants=(one)
    grep -q '^CONFIG_SIM_C5_MOTORS=y' "$W/.config" && variants=(demo foc)
    local v
    for v in "${variants[@]}"; do
        link_variant "$b" "$W" "$v" "$CFLAGS"
    done
    cp "$W/native/klipper.dict" "$DEST/$b.dict"
    local names=("$b") n
    [ "$b" = main ] && names+=("$b-foc")
    for n in "${names[@]}"; do
        echo "$n: Kiln $(git -C "$KILN" rev-parse --short HEAD), Klipper $(git -C "$KLIPPER" describe --always --tags 2>/dev/null), real dict $(basename "$(dirname "$dict")")/$(basename "$dict"), emcc $(emcc --version | head -1 | sed 's/.*) //')"
    done >> "$DEST/BUILD.txt.new"
}

rm -f "$DEST/BUILD.txt.new"
for b in "${BOARDS[@]}"; do
    echo "== $b"
    build_board "$b"
done
# the boards not rebuilt keep their lines
for b in main main-foc eboard heater adxl; do
    grep -q "^$b: " "$DEST/BUILD.txt.new" || grep "^$b: " "$DEST/BUILD.txt" >> "$DEST/BUILD.txt.new" 2>/dev/null || true
done
sort -o "$DEST/BUILD.txt" "$DEST/BUILD.txt.new"
rm -f "$DEST/BUILD.txt.new"
# the Creator 5's boards against Kiln's builds, the accelerometer board against its native build
C5=() ; for b in "${BOARDS[@]}"; do [ "$b" = adxl ] || C5+=("$b"); done
[ ${#C5[@]} -eq 0 ] || python3 "$HERE/check_dicts.py" "$DICTS" "$DEST" "${C5[@]}"
[[ " ${BOARDS[*]} " != *" adxl "* ]] || python3 "$HERE/check_dicts.py" "$HERE/configs" "$DEST" adxl
ls -la "$DEST"
