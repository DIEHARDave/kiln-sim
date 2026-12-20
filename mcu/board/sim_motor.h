#ifndef __SIM_MOTOR_H
#define __SIM_MOTOR_H
// sim_plant.cpp: the Creator 5's three motors, as Kiln's two-phase hybrid
// stepper model (klipper/creator5/motor/sim/hybrid_stepper.h) behind the
// simulated power stages of c5_motor.c
#include <stdint.h>
#ifdef __cplusplus
extern "C" {
#endif
// Run motor ch for dt seconds on phase voltages va, vb (V); with the
// bridge off no current flows and the rotor stays where it is
void sim_plant_step(uint8_t ch, float va, float vb, float dt, int on);
// The phase currents (A) and the rotor's mechanical angle (rad, unwrapped)
void sim_plant_currents(uint8_t ch, float *ia, float *ib);
double sim_plant_angle(uint8_t ch);
void sim_plant_set_model(int on);
#ifdef __cplusplus
}
#endif
#endif
