// Klipper's MCU code in WebAssembly: the Creator 5 main board's motors.
// Kiln's own model (klipper/creator5/motor/sim/hybrid_stepper.cpp, the one
// its host simulations of the step glue and stage C run against): its
// defaults (50 pole pairs, detent, friction, a rigid load, a 24 V bus)
// with each motor's electrical values as Kiln OS's creator5.cfg has them
// for the tested printer ([creator5_motor stepper_x/y/z]: X and Y as the
// bench measured them, Z stock's).
//
// Copyright (C) 2026  Hunter Laux
// This file may be distributed under the terms of the GNU GPLv3 license.

#include <new>
#include "hybrid_stepper.h"
#include "sim_motor.h"

// No static constructors (as Klipper's firmware): placed on first use
alignas(HybridStepper) static unsigned char mem[3][sizeof(HybridStepper)];
static HybridStepper *motor[3];

// phase_resistance, phase_inductance, torque_constant, dead_time_loss
static const struct { double R, L, Kt, Vdt; } MOTOR[3] = {
    { 1.60, 0.0030, 0.22, 0.25 },   // X (channel 0)
    { 1.69, 0.0027, 0.22, 0.18 },   // Y
    { 1.7, 0.0026, 0.1729, 0.24 },  // Z (no dead_time_loss: the model's default)
};

static HybridStepper &
get(uint8_t ch)
{
    if (!motor[ch]) {
        HybridStepperParams p;
        p.R = MOTOR[ch].R;
        p.L = MOTOR[ch].L;
        p.Kt = MOTOR[ch].Kt;
        p.Vdt = MOTOR[ch].Vdt;
        motor[ch] = new (mem[ch]) HybridStepper(p);
    }
    return *motor[ch];
}

extern "C" void
sim_plant_step(uint8_t ch, float va, float vb, float dt, int on)
{
    if (ch >= 3)
        return;
    HybridStepper &m = get(ch);
    if (!on) {
        // bridge off: an open circuit, no current, no torque; the rotor
        // comes to rest where it is (the belt's friction)
        m.s.ia = m.s.ib = 0;
        m.s.w = 0;
        return;
    }
    m.step(va, vb, dt);
}

extern "C" void
sim_plant_currents(uint8_t ch, float *ia, float *ib)
{
    HybridStepper &m = get(ch < 3 ? ch : 0);
    *ia = (float)m.s.ia;
    *ib = (float)m.s.ib;
}

extern "C" double
sim_plant_angle(uint8_t ch)
{
    return ch < 3 ? get(ch).s.th : 0;
}
