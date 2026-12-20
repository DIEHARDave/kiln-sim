// Klipper's MCU code in WebAssembly: the Creator 5 main board's motors.
// Two plants, picked at run time (sim_plant_set_model):
// - the model: Kiln's own (klipper/creator5/motor/sim/hybrid_stepper.cpp,
//   the one its host simulations of the step glue and stage C run
//   against) as it is, 10 RK4 steps per control period; for tests;
// - fast (the default): the same motor in one cheap step per period,
//   for the page: each phase's current on its exact RL response to the
//   period's voltage and back-EMF, a rigid rotor with viscous and Coulomb
//   friction, the dead time as a clamped sign; no detent torque.
// Both: the model's defaults (50 pole pairs, friction, a rigid load, a 24 V
// bus) with each motor's electrical values as Kiln OS's creator5.cfg has
// them for the tested printer ([creator5_motor stepper_x/y/z]: X and Y as
// the bench measured them, Z stock's).
//
// Copyright (C) 2026  Hunter Laux
// This file may be distributed under the terms of the GNU GPLv3 license.

#include <cmath>
#include <new>
#include "hybrid_stepper.h"
#include "sim_motor.h"

// No static constructors (as Klipper's firmware): placed on first use
alignas(HybridStepper) static unsigned char mem[3][sizeof(HybridStepper)];
static HybridStepper *motor[3];
static int model; // 1: Kiln's model; 0: the fast plant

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

// The fast plant: one step of dt with the voltages held
static void
fast_step(HybridStepper &m, double va, double vb, double dt)
{
    const HybridStepperParams &p = m.p_;
    HybridStepperState &x = m.s;
    const double pp = p.pole_pairs, psi = p.Kt / pp;
    const double te = pp * x.th, se = std::sin(te), ce = std::cos(te);
    auto clamp1 = [](double v) { return v > 1 ? 1. : v < -1 ? -1. : v; };
    // the RL response over dt to the held source (voltage, dead time,
    // back-EMF): i -> i_inf exponentially
    // (dt is the control period: the decay is worked out once per motor)
    static double decay_dt[3], decay[3];
    const int ch = &m == motor[0] ? 0 : &m == motor[1] ? 1 : 2;
    if (dt != decay_dt[ch]) {
        decay_dt[ch] = dt;
        decay[ch] = std::exp(-p.R * dt / p.L);
    }
    const double a = decay[ch];
    const double ea = va - p.Vdt * clamp1(x.ia / 0.02) + pp * x.w * psi * se;
    const double eb = vb - p.Vdt * clamp1(x.ib / 0.02) - pp * x.w * psi * ce;
    x.ia = ea / p.R + (x.ia - ea / p.R) * a;
    x.ib = eb / p.R + (x.ib - eb / p.R) * a;
    // the rotor, semi-implicit
    const double T = pp * psi * (x.ib * ce - x.ia * se);
    x.w += dt * (T - p.B * x.w - p.Tc * clamp1(x.w / 0.05) - p.T_load) / p.J;
    x.th += dt * x.w;
    x.thL = x.th;
    x.wL = x.w;
}

extern "C" void
sim_plant_set_model(int on)
{
    model = on;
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
    if (model)
        m.step(va, vb, dt);
    else
        fast_step(m, va, vb, dt);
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
