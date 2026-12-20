// Klipper's MCU code in WebAssembly: a kinematic stand-in for the
// SimpleFOC side of Kiln's step glue (stepglue_foc.h, stagec_foc.h). The
// glue itself (stepglue.c, stepglue_klipper.c, stagec.c) is Kiln's real
// code; here the motor is ideal: its rotor is where the glue aims it, its
// phase current the vector the glue asks for. Open loop only: stage C's
// observer has no motor to observe, so a motor in mode hybrid never
// becomes ready (the glue then reports "Motor start-up failed").
//
// Copyright (C) 2026  Hunter Laux
// This file may be distributed under the terms of the GNU GPLv3 license.

#include <math.h> // cosf
#include <stdint.h>
#include "stepglue_hw.h" // STEPGLUE_MAX_CHANNELS
#include "stepglue_foc.h"
#include "stagec_foc.h"
#include "sim_motor.h"

// SimpleFOC's start-up (alignment) takes this long on the board's first
// try; the stand-in waits as long before it reports ready
#define INIT_US 100000

static struct {
    uint8_t created, init_state, on, pole_pairs;
    float r, angle, current, ia, ib;
} m[STEPGLUE_MAX_CHANNELS];

uint32_t stepglue_foc_blocking_calls;

int
stepglue_foc_create(uint8_t ch, const struct stepglue_foc_params *p)
{
    if (ch >= STEPGLUE_MAX_CHANNELS || m[ch].created)
        return -1;
    m[ch].created = 1;
    m[ch].init_state = 0;
    m[ch].on = 0;
    m[ch].pole_pairs = p->pole_pairs;
    m[ch].r = p->r;
    m[ch].ia = m[ch].ib = 0.0f;
    return 0;
}

void
stepglue_foc_destroy(uint8_t ch)
{
    if (ch < STEPGLUE_MAX_CHANNELS)
        m[ch].created = m[ch].on = 0;
}

uint32_t
stepglue_foc_init_step(uint8_t ch)
{
    if (ch >= STEPGLUE_MAX_CHANNELS || !m[ch].created)
        return 0;
    if (m[ch].init_state == 0) {
        m[ch].init_state = 1;
        return INIT_US;
    }
    m[ch].init_state = 2;
    return 0;
}

int
stepglue_foc_ready(uint8_t ch)
{
    return ch < STEPGLUE_MAX_CHANNELS && m[ch].init_state == 2;
}

void
stepglue_foc_enable(uint8_t ch, int on)
{
    if (ch >= STEPGLUE_MAX_CHANNELS)
        return;
    m[ch].on = !!on;
    if (!on)
        m[ch].ia = m[ch].ib = 0.0f;
}

void
stepglue_foc_run(uint8_t ch, const struct stepglue_foc_in *in)
{
    if (ch >= STEPGLUE_MAX_CHANNELS)
        return;
    m[ch].angle = in->angle;
    m[ch].current = in->current;
    if (m[ch].on) {
        float th = in->angle * m[ch].pole_pairs;
        m[ch].ia = in->current * cosf(th);
        m[ch].ib = in->current * sinf(th);
    }
}

void
stepglue_foc_voltage(uint8_t ch, float *ua, float *ub)
{
    // An ideal winding at rest: the resistive drop only
    *ua = ch < STEPGLUE_MAX_CHANNELS ? m[ch].r * m[ch].ia : 0.0f;
    *ub = ch < STEPGLUE_MAX_CHANNELS ? m[ch].r * m[ch].ib : 0.0f;
}

// The phase currents the power stage's sense reads (c5_motor.c)
void
sim_motor_currents(uint8_t ch, float *ia, float *ib)
{
    *ia = ch < STEPGLUE_MAX_CHANNELS ? m[ch].ia : 0.0f;
    *ib = ch < STEPGLUE_MAX_CHANNELS ? m[ch].ib : 0.0f;
}

// Stage C: no observer here
int stagec_foc_create(uint8_t ch, const struct stagec_foc_params *p) { (void)ch; (void)p; return 0; }
void stagec_foc_destroy(uint8_t ch) { (void)ch; }
uint32_t stagec_foc_init_step(uint8_t ch) { (void)ch; return 0; }
int stagec_foc_ready(uint8_t ch) { (void)ch; return -1; }
void stagec_foc_enable(uint8_t ch, int on) { (void)ch; (void)on; }
void
stagec_foc_observe(uint8_t ch, float ia, float ib, struct stagec_obs *o)
{
    (void)ch; (void)ia; (void)ib;
    o->angle = o->flux_a = o->flux_b = o->ua = o->ub = 0.0f;
}
void
stagec_foc_run(uint8_t ch, const struct stagec_foc_in *in, struct stagec_foc_out *out)
{
    (void)ch; (void)in;
    out->id = out->iq = out->vd = out->vq = 0.0f;
}
void stagec_foc_set_params(uint8_t ch, float r, float l, float ke, float vdt, float flux_gain)
{ (void)ch; (void)r; (void)l; (void)ke; (void)vdt; (void)flux_gain; }
void stagec_foc_set_flux(uint8_t ch, float angle, float ia, float ib)
{ (void)ch; (void)angle; (void)ia; (void)ib; }
