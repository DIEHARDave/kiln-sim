// Klipper's MCU code in WebAssembly: the Creator 5 main board's power
// stages, simulated, under Kiln's real step glue (stepglue_hw.h; the
// board's own layer is Kiln OS's src/stm32/creator5_motor.c). What the
// glue sees is the board's: its limits (stepglue_board, the same values),
// a control call every PWM period at 20 kHz with the sampling instant, the
// current sense's 51 ms zero measurement after the stages start (a stage
// switched on before that stays off and its sense reports a fault), and
// motor_probe with the board's argument checks. Each period the motor
// (sim_plant.cpp, Kiln's hybrid stepper model) runs on the duties the
// glue wrote the period before (pwm_delay 1), and the sense reads its
// phase currents in the board's 10 A / 4096 steps.
//
// The demo build (mcu/build.sh: SIM_CONTROL_HZ=2000, sim_demo.c in place
// of SimpleFOC, stage C's period and the model) runs the control call at
// 2 kHz; the zero measurement and motor_probe's counts stay in the
// board's own time (51 ms; 50 us periods), the dictionary the same.
//
// Copyright (C) 2026  Hunter Laux
// This file may be distributed under the terms of the GNU GPLv3 license.

#include <math.h> // roundf
#include <string.h> // memcpy
#include <stdint.h>
#include "autoconf.h" // CONFIG_CLOCK_FREQ
#include "board/misc.h" // timer_read_time
#include "command.h" // DECL_COMMAND
#include "sched.h" // DECL_SHUTDOWN
#include "stepglue_hw.h" // stepglue_board
#include "sim_motor.h"

#ifdef __EMSCRIPTEN__
#include <emscripten/emscripten.h>
#define EXPORT EMSCRIPTEN_KEEPALIVE
#else
#define EXPORT
#endif

#define BOARD_HZ 20000 // the board's PWM and control rate
#ifdef SIM_CONTROL_HZ
#define CONTROL_HZ SIM_CONTROL_HZ
#else
#define CONTROL_HZ BOARD_HZ
#endif
_Static_assert(BOARD_HZ % CONTROL_HZ == 0 && CONFIG_CLOCK_FREQ % CONTROL_HZ == 0,
               "the control rate divides the board's");
#define BOARD_PER_CONTROL (BOARD_HZ / CONTROL_HZ) // board periods per control call
#define PERIOD_TICKS (CONFIG_CLOCK_FREQ / CONTROL_HZ)
#define CAL_SAMPLES (1024 / BOARD_PER_CONTROL) // the zero measurement: 51 ms, as the board's
// The board's probe limits (in its 300 MHz timer's ticks)
#define PWM_PERIOD 15000
#define WINDOW_MIN 750
#define PROBE_WINDOW_MAX (PWM_PERIOD / 8)
#define PROBE_PERIODS_MAX 40000
#define PROBE_SETTLE_MAX 20000
#define SENSE_LSB (10.0f / 4096) // A
#define VBUS 24.0f

STEPGLUE_VISIBLE const struct stepglue_board stepglue_board = {
    .channels = 3,
    .clock_freq = CONFIG_CLOCK_FREQ,
    .control_hz = CONTROL_HZ,
    .pwm_delay = 1,
    .vbus_mv = 24000,
    .max_run_ma = {2000, 2000, 1500},
    .trip_ma = {2500, 2500, 2000},
    .vlimit_mv = 21600,
};

static struct {
    uint8_t running;
    uint16_t cal_count;
    uint8_t want_on[3], on[3];
    float pending[3][4], active[3][4]; // duties 1A, 1B, 2A, 2B
    struct timer timer;
} st;

static void
duties_idle(uint8_t ch)
{
    for (int i = 0; i < 4; i++)
        st.pending[ch][i] = st.active[ch][i] = 0.5f;
}

enum { PROBE_IDLE, PROBE_RUN, PROBE_DONE };
enum { PROBE_OK, PROBE_NOT_READY, PROBE_BUSY, PROBE_BAD_ARGS, PROBE_RAIL };
static struct {
    uint8_t state, ch, pin, status;
    uint16_t settle, periods, count, used;
} probe;
static struct task_wake probe_wake;

static void
probe_finish(uint8_t status)
{
    probe.status = status;
    probe.state = PROBE_DONE;
    sched_wake_task(&probe_wake);
}

// One PWM period: the samples of this period, then the glue's control step
static uint_fast8_t
control_event(struct timer *t)
{
    uint32_t sample_clock = t->waketime;
    if (st.cal_count < CAL_SAMPLES)
        st.cal_count++;
    // (counted in the board's 50 us periods, as the host sizes them)
    if (probe.state == PROBE_RUN) {
        probe.count += BOARD_PER_CONTROL;
        if (probe.count > probe.settle) {
            // the board's periods past the settle time, as the board counts
            uint32_t used = probe.count - probe.settle;
            probe.used = used < probe.periods ? used : probe.periods;
            if (probe.count >= (uint32_t)probe.settle + probe.periods)
                probe_finish(PROBE_OK);
        }
    }
    stepglue_control(sample_clock);
    // the motors for one period, on the previous period's duties
    for (int ch = 0; ch < 3; ch++) {
        const float *d = st.active[ch];
        sim_plant_step(ch, (d[1] - d[0]) * VBUS, (d[3] - d[2]) * VBUS
                       , 1.0f / CONTROL_HZ, st.on[ch]);
        memcpy(st.active[ch], st.pending[ch], sizeof(st.active[ch]));
    }
    t->waketime += PERIOD_TICKS;
    return SF_RESCHEDULE;
}

static void
power_stage_start(void)
{
    st.running = 1;
    st.cal_count = 0;
    for (int ch = 0; ch < 3; ch++)
        duties_idle(ch);
    st.timer.func = control_event;
    st.timer.waketime = timer_read_time() + PERIOD_TICKS;
    sched_add_timer(&st.timer);
}

void
command_motor_probe(uint32_t *args)
{
    uint8_t ch = args[0], pin = args[1];
    uint32_t window = args[2], settle = args[3], periods = args[4];
    if (probe.state != PROBE_IDLE)
        return;
    probe.ch = ch < 3 ? ch : 0;
    probe.pin = pin;
    probe.count = probe.used = 0;
    if (ch >= 3 || pin >= 4 || window < WINDOW_MIN
        || window > PROBE_WINDOW_MAX || !periods
        || periods > PROBE_PERIODS_MAX || settle < 2
        || settle > PROBE_SETTLE_MAX) {
        probe_finish(PROBE_BAD_ARGS);
        return;
    }
    if (!st.running)
        power_stage_start();
    if (st.cal_count < CAL_SAMPLES) {
        probe_finish(PROBE_NOT_READY);
        return;
    }
    if (st.want_on[ch] || st.on[ch]) {
        probe_finish(PROBE_BUSY);
        return;
    }
    probe.settle = settle;
    probe.periods = periods;
    probe.state = PROBE_RUN;
}
DECL_COMMAND(command_motor_probe, "motor_probe channel=%c input=%c window=%hu"
             " settle=%hu periods=%hu");

void
creator5_probe_task(void)
{
    if (!sched_check_wake(&probe_wake) || probe.state != PROBE_DONE)
        return;
    // An ideal winding with nothing to sense through: zero sums
    sendf("motor_probe_result channel=%c input=%c status=%c used=%hu"
          " sum_a=%i sum_b=%i zero_a=%hu zero_b=%hu", probe.ch, probe.pin,
          probe.status, probe.used, 0, 0, (uint16_t)32768, (uint16_t)32768);
    probe.state = PROBE_IDLE;
}
DECL_TASK(creator5_probe_task);

void
creator5_motor_shutdown(void)
{
    for (int ch = 0; ch < 3; ch++)
        st.want_on[ch] = st.on[ch] = 0;
    st.running = 0; // Klipper's shutdown has dropped the timer
    probe.state = PROBE_IDLE;
}
DECL_SHUTDOWN(creator5_motor_shutdown);

STEPGLUE_VISIBLE uint32_t
stepglue_hw_clock(void)
{
    return timer_read_time();
}

STEPGLUE_VISIBLE int
stepglue_hw_pwm_setup(uint8_t ch)
{
    if (ch >= 3)
        return -1;
    if (!st.running)
        power_stage_start();
    return 0;
}

void
stepglue_hw_pwm_off(uint8_t ch)
{
    if (ch < 3) {
        st.want_on[ch] = st.on[ch] = 0;
        duties_idle(ch);
    }
}

void
stepglue_hw_pwm_on(uint8_t ch)
{
    if (ch >= 3)
        return;
    if (probe.state == PROBE_RUN && probe.ch == ch)
        probe_finish(PROBE_BUSY);
    st.want_on[ch] = 1;
    for (int i = 0; i < 4; i++)
        st.pending[ch][i] = 0.5f;
    // Not before the zero is measured: the outputs stay off
    if (st.running && st.cal_count >= CAL_SAMPLES)
        st.on[ch] = 1;
}

STEPGLUE_VISIBLE void
stepglue_hw_pwm_write(uint8_t ch, const float duty[4])
{
    if (ch < 3 && st.on[ch])
        memcpy(st.pending[ch], duty, sizeof(st.pending[ch]));
}

int
stepglue_hw_sense(uint8_t ch, float *ia, float *ib)
{
    *ia = *ib = 0.0f;
    if (ch >= 3)
        return -1;
    if (st.cal_count < CAL_SAMPLES)
        return st.want_on[ch] ? -1 : 0;
    if (st.on[ch]) {
        sim_plant_currents(ch, ia, ib);
        *ia = roundf(*ia / SENSE_LSB) * SENSE_LSB;
        *ib = roundf(*ib / SENSE_LSB) * SENSE_LSB;
    }
    return 0;
}

// The host's view of a motor: energized (the stage on) or not, and the
// rotor's angle (rad, unwrapped), which is where the axis is. (gpio.c
// counts the step pin too: wasm_motor_position.)
EXPORT int
wasm_motor_on(int ch)
{
    return ch >= 0 && ch < 3 && st.on[ch];
}

EXPORT double
wasm_motor_angle(int ch)
{
    return ch >= 0 && ch < 3 ? sim_plant_angle(ch) : 0;
}

// The motors' plant: 1 Kiln's model (for tests), 0 the fast one (sim_plant.cpp)
EXPORT void
wasm_plant_model(int on)
{
    sim_plant_set_model(on);
}
