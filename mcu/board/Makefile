# Klipper's MCU code in WebAssembly (kiln-sim mcu/board/): replaces
# src/simulator/Makefile in the build tree

dirs-y += src/simulator src/generic

src-y += simulator/main.c simulator/gpio.c simulator/timer.c simulator/serial.c
src-y += simulator/board_dict.c
src-y += generic/crc16_ccitt.c generic/alloc.c
src-y += generic/timer_irq.c generic/serial_irq.c
src-$(CONFIG_SIM_FREQCOUNT) += simulator/freqcount.c
src-$(CONFIG_SIM_ADXL345) += simulator/sim_adxl345.c

# Kiln's step glue, as the GD32H7 build has it (mcu/build.sh links its
# sources into src/stepglue/), on simulated power stages (c5_motor.c). Its
# C++ side (SimpleFOC, stepglue_foc.cpp, stagec_foc.cpp) and the motor
# model (sim_plant.cpp) mcu/build.sh compiles and links itself: Klipper's
# build here only makes the command tables and the dictionary
ifeq ($(CONFIG_SIM_C5_MOTORS),y)
CFLAGS += -Isrc/stepglue -DSTEPGLUE_VPIN_BASE=192 -DSTEPGLUE_STAGEC=1
CFLAGS_klipper.elf += -lm
dirs-y += src/stepglue
src-y += simulator/c5_motor.c
src-y += stepglue/stepglue.c stepglue/stepglue_klipper.c stepglue/stagec.c
endif
