/* What sl_touch.c uses of Linux's evdev interface; Emscripten has no such
 * header. No device is ever opened here: the page calls sl_touch().
 * SPDX-License-Identifier: GPL-2.0-or-later */
#ifndef KILN_SIM_LINUX_INPUT_H
#define KILN_SIM_LINUX_INPUT_H
#include <stdint.h>
#include <sys/time.h>
struct input_event { struct timeval time; uint16_t type, code; int32_t value; };
enum { EV_SYN = 0, EV_KEY = 1, EV_ABS = 3, SYN_REPORT = 0, ABS_X = 0, ABS_Y = 1,
       ABS_MT_POSITION_X = 0x35, ABS_MT_POSITION_Y = 0x36, BTN_TOUCH = 0x14a };
#endif
