// Klipper's MCU code in WebAssembly: the Creator 5 main board's motors for
// the demo (the page's default; mcu/build.sh builds the board both ways).
// Kiln's step glue stays real (its commands and checks, the step queue,
// path reconstruction, energize, hold and ramp, the watchdogs, stage C's
// set-up and status); what goes is the physics below it: SimpleFOC, stage
// C's per period work and the motor model. Each motor here is ideal: the
// rotor is at the commanded position (the glue's reconstructed path), and
// the sense reads the commanded current vector, a quarter electrical turn
// ahead of it, as an unloaded stepper's. Stage C never closes its loop
// (no observer), so MOTOR_IDENTIFY gets no result; mcu/test runs the real
// path too (npm run test:mcu:foc, test:mcu:model).
//
// The glue calls stage C through stagec_create/run/voltage; mcu/build.sh
// compiles stepglue.c (only) with those names mapped to the sim_demo_*
// ones below, which take the period instead. stagec.c is linked as it
// is, for its configuration, status and queries.
//
// Copyright (C) 2026  Hunter Laux
// This file may be distributed under the terms of the GNU GPLv3 license.

#include <math.h>
#include <stdint.h>
#include "stagec.h"
#include "stagec_foc.h"
#include "stepglue_foc.h"
#include "stepglue_hw.h"
#include "sim_motor.h"

#define PI 3.14159265358979323846

static struct {
    uint8_t created, known, has_last, pp;
    uint16_t usteps;
    int32_t last_base;
    float last_off, last_ang;
    double angle;  // rad, mechanical, unwrapped: where the rotor is
    float ia, ib;  // A, what the sense reads next
} demo[3];

// The sense: the current vector cur at electrical angle th plus a
// quarter turn (the rotor's d axis at th)
static void
sense_at(uint8_t ch, float th, float cur)
{
    demo[ch].ia = -cur * sinf(th);
    demo[ch].ib = cur * cosf(th);
}

static float
wrap_pi(float a)
{
    while (a > PI)
        a -= 2 * PI;
    while (a < -PI)
        a += 2 * PI;
    return a;
}

/****************************************************************
 * Z: the glue's open loop (stepglue_foc.h)
 ****************************************************************/

int
stepglue_foc_create(uint8_t ch, const struct stepglue_foc_params *p)
{
    if (ch >= 3 || demo[ch].created)
        return -1;
    demo[ch].created = 1;
    demo[ch].pp = p->pole_pairs;
    demo[ch].has_last = 0;
    return stepglue_hw_pwm_setup(ch); // the power stages' control timer
}

void
stepglue_foc_destroy(uint8_t ch)
{
    if (ch < 3)
        demo[ch].created = demo[ch].has_last = 0; // the rotor stays where it is
}

uint32_t stepglue_foc_init_step(uint8_t ch) { return 0; }
int stepglue_foc_ready(uint8_t ch) { return 1; }

void
stepglue_foc_enable(uint8_t ch, int on)
{
    if (ch >= 3)
        return;
    demo[ch].has_last = 0;
    if (!on)
        demo[ch].ia = demo[ch].ib = 0;
}

// in->angle: the commanded position (mechanical, wrapped to one turn, one
// full step back: a constant the difference drops) plus the ripple term
void
stepglue_foc_run(uint8_t ch, const struct stepglue_foc_in *in)
{
    if (ch >= 3)
        return;
    if (demo[ch].has_last)
        demo[ch].angle += wrap_pi(in->angle - demo[ch].last_ang);
    demo[ch].last_ang = in->angle;
    demo[ch].has_last = 1;
    sense_at(ch, in->angle * demo[ch].pp, in->current);
}

void
stepglue_foc_voltage(uint8_t ch, float *ua, float *ub)
{
    *ua = *ub = 0; // no offset to learn
}

/****************************************************************
 * X and Y: stage C
 ****************************************************************/

__typeof__(stagec_create) sim_demo_stagec_create;
__typeof__(stagec_run) sim_demo_stagec_run;
__typeof__(stagec_voltage) sim_demo_stagec_voltage;

int
sim_demo_stagec_create(uint8_t ch, const struct stagec_setup *s)
{
    if (ch < 3) {
        demo[ch].known = 1;
        demo[ch].pp = s->pole_pairs;
        demo[ch].usteps = s->microsteps;
        demo[ch].has_last = 0;
    }
    return stagec_create(ch, s);
}

// One period: the rotor to the commanded position (base + off microsteps
// at sample + lead, exact in the integer part); no events
int
sim_demo_stagec_run(uint8_t ch, const struct stagec_in *in)
{
    if (ch >= 3 || !demo[ch].known)
        __builtin_trap(); // stepglue.c wasn't built with the names mapped
    const int32_t per_turn = 4 * demo[ch].usteps; // microsteps per electrical turn
    if (demo[ch].has_last)
        demo[ch].angle += ((double)(in->base - demo[ch].last_base)
                           + (in->off - demo[ch].last_off))
                          * (2 * PI) / ((double)per_turn * demo[ch].pp);
    demo[ch].last_base = in->base;
    demo[ch].last_off = in->off;
    demo[ch].has_last = 1;
    int32_t b = in->base % per_turn;
    if (b < 0)
        b += per_turn;
    sense_at(ch, ((float)b + in->off) * (float)(2 * PI) / (float)per_turn, in->cur);
    return 0;
}

int
sim_demo_stagec_voltage(uint8_t ch, float *ua, float *ub)
{
    *ua = *ub = 0;
    return 1; // all open loop
}

// stage C's SimpleFOC side: set-up only; the per period calls belong to
// the real stagec_run, which the demo never calls
int
stagec_foc_create(uint8_t ch, const struct stagec_foc_params *p)
{
    if (ch >= 3)
        return -1;
    return stepglue_hw_pwm_setup(ch);
}

void stagec_foc_destroy(uint8_t ch) { if (ch < 3) demo[ch].has_last = 0; }
uint32_t stagec_foc_init_step(uint8_t ch) { return 0; }
int stagec_foc_ready(uint8_t ch) { return 1; }

void
stagec_foc_enable(uint8_t ch, int on)
{
    if (ch >= 3)
        return;
    demo[ch].has_last = 0;
    if (!on)
        demo[ch].ia = demo[ch].ib = 0;
}

void
stagec_foc_set_params(uint8_t ch, float r, float l, float ke, float vdt, float flux_gain)
{
}

void
stagec_foc_observe(uint8_t ch, float ia, float ib, struct stagec_obs *o)
{
    __builtin_trap();
}

void
stagec_foc_run(uint8_t ch, const struct stagec_foc_in *in, struct stagec_foc_out *out)
{
    __builtin_trap();
}

void
stagec_foc_set_flux(uint8_t ch, float angle, float ia, float ib)
{
    __builtin_trap();
}

/****************************************************************
 * The plant (sim_motor.h): the rotor moves in the calls above
 ****************************************************************/

void
sim_plant_step(uint8_t ch, float va, float vb, float dt, int on)
{
}

void
sim_plant_currents(uint8_t ch, float *ia, float *ib)
{
    *ia = ch < 3 ? demo[ch].ia : 0;
    *ib = ch < 3 ? demo[ch].ib : 0;
}

double
sim_plant_angle(uint8_t ch)
{
    return ch < 3 ? demo[ch].angle : 0;
}

void
sim_plant_set_model(int on)
{
}
