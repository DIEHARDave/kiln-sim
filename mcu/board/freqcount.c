// Klipper's MCU code in WebAssembly: Kiln's frequency counter (the Creator
// 5 toolhead's probe; Kiln OS's src/stm32/freqcount.c) on a simulated
// input. The commands, the sample values and their reporting are the real
// module's; in place of the timers, a timer of Klipper's own ends a block
// every sample period and counts the edges of the frequency the host sets
// (the oscillator: wasm_set_freq).
//
// Copyright (C) 2026  Hunter Laux
// This file may be distributed under the terms of the GNU GPLv3 license.

#include <string.h> // memcpy
#include "autoconf.h" // CONFIG_CLOCK_FREQ
#include "basecmd.h" // oid_alloc
#include "board/misc.h" // timer_read_time
#include "command.h" // DECL_COMMAND
#include "sched.h" // DECL_TASK
#include "sensor_bulk.h" // sensor_bulk_report
#include "trigger_analog.h" // trigger_analog_update

#ifdef __EMSCRIPTEN__
#include <emscripten/emscripten.h>
#define EXPORT EMSCRIPTEN_KEEPALIVE
#else
#define EXPORT
#endif

enum { FE_OVERRUN, FE_RATE };
DECL_ENUMERATION("freqcount_error:", "OVERRUN", FE_OVERRUN);
DECL_ENUMERATION("freqcount_error:", "RATE_TOO_HIGH", FE_RATE);

#define MIN_TICKS (CONFIG_CLOCK_FREQ / 20000) // 50us: shortest sample period

struct freqcount {
    struct sensor_bulk sb;
    struct trigger_analog *ta;
    struct timer timer;
    uint32_t target_ticks;
    uint8_t flags, shift, active;
    double phase; // edges counted toward the next one
    struct { uint32_t time, ticks, n; } ring[4];
    uint8_t head, tail, errors;
};

enum { FF_FREQ = 1 << 0 };

static double input_hz = 1.0e6;
static struct task_wake freqcount_wake;

// The oscillator's frequency, Hz
EXPORT void wasm_set_freq(double hz) { input_hz = hz > 0 ? hz : 0; }

void command_config_freqcount(uint32_t *args);

static uint_fast8_t
fc_event(struct timer *t)
{
    struct freqcount *fc = container_of(t, struct freqcount, timer);
    if (!fc->active)
        return SF_DONE;
    // The edges in this period: whole counts, the remainder carried on
    double edges = fc->phase + input_hz * fc->target_ticks / CONFIG_CLOCK_FREQ;
    uint32_t n = (uint32_t)edges;
    fc->phase = edges - n;
    uint8_t next = (fc->head + 1) % ARRAY_SIZE(fc->ring);
    if (next == fc->tail) {
        fc->errors |= 1 << FE_OVERRUN;
    } else if (n) {
        fc->ring[fc->head].time = t->waketime;
        fc->ring[fc->head].ticks = fc->target_ticks;
        fc->ring[fc->head].n = n;
        fc->head = next;
    }
    sched_wake_task(&freqcount_wake);
    t->waketime += fc->target_ticks;
    return SF_RESCHEDULE;
}

static void
fc_add_value(struct freqcount *fc, uint8_t oid, uint32_t time, uint32_t value)
{
    uint8_t *d = &fc->sb.data[fc->sb.data_count];
    memcpy(&d[0], &time, sizeof(time));
    memcpy(&d[4], &value, sizeof(value));
    fc->sb.data_count += 8;
    if (fc->sb.data_count + 8 > ARRAY_SIZE(fc->sb.data))
        sensor_bulk_report(&fc->sb, oid);
}

void
command_config_freqcount(uint32_t *args)
{
    struct freqcount *fc = oid_alloc(args[0], command_config_freqcount
                                     , sizeof(*fc));
    fc->timer.func = fc_event;
}
DECL_COMMAND(command_config_freqcount, "config_freqcount oid=%c");

void
freqcount_attach_trigger_analog(uint32_t *args)
{
    struct freqcount *fc = oid_lookup(args[0], command_config_freqcount);
    fc->ta = trigger_analog_oid_lookup(args[1]);
}
DECL_COMMAND(freqcount_attach_trigger_analog,
             "freqcount_attach_trigger_analog oid=%c trigger_analog_oid=%c");

void
command_query_freqcount(uint32_t *args)
{
    struct freqcount *fc = oid_lookup(args[0], command_config_freqcount);
    sched_del_timer(&fc->timer);
    fc->active = 0;
    if (!args[1])
        return;
    if (args[1] < MIN_TICKS || args[3] > 31 || args[4] > 15 || args[5] > 3)
        shutdown("Invalid freqcount parameters");
    fc->target_ticks = args[1];
    fc->flags = args[2];
    fc->shift = args[3];
    fc->errors = 0;
    fc->head = fc->tail = 0;
    fc->phase = 0;
    sensor_bulk_reset(&fc->sb);
    fc->active = 1;
    fc->timer.waketime = timer_read_time() + fc->target_ticks;
    sched_add_timer(&fc->timer);
}
DECL_COMMAND(command_query_freqcount,
             "query_freqcount oid=%c rest_ticks=%u flags=%c shift=%c"
             " filter=%c prescale=%c");

void
freqcount_task(void)
{
    if (!sched_check_wake(&freqcount_wake))
        return;
    uint8_t oid;
    struct freqcount *fc;
    foreach_oid(oid, fc, command_config_freqcount) {
        uint8_t errors = fc->errors;
        fc->errors = 0;
        uint_fast8_t code;
        for (code = 0; errors; code++, errors >>= 1) {
            if (!(errors & 1))
                continue;
            trigger_analog_note_error(fc->ta, code);
            fc_add_value(fc, oid, timer_read_time(), 0xffff0000 | code);
        }
        while (fc->tail != fc->head) {
            uint32_t time = fc->ring[fc->tail].time;
            uint32_t ticks = fc->ring[fc->tail].ticks;
            uint32_t n = fc->ring[fc->tail].n;
            fc->tail = (fc->tail + 1) % ARRAY_SIZE(fc->ring);
            uint64_t v = ((fc->flags & FF_FREQ)
                          ? ((uint64_t)n << fc->shift) / ticks
                          : ((uint64_t)ticks << fc->shift) / n);
            uint32_t value = v > 0x7fffffff ? 0x7fffffff : v;
            trigger_analog_update(fc->ta, value);
            fc_add_value(fc, oid, time, value);
        }
    }
}
DECL_TASK(freqcount_task);

void
freqcount_shutdown(void)
{
    uint8_t oid;
    struct freqcount *fc;
    foreach_oid(oid, fc, command_config_freqcount) {
        fc->active = 0;
    }
}
DECL_SHUTDOWN(freqcount_shutdown);
