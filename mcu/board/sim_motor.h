#ifndef __SIM_MOTOR_H
#define __SIM_MOTOR_H
#include <stdint.h>
// foc_stub.c: the stand-in motor's phase currents, for c5_motor.c's sense
void sim_motor_currents(uint8_t ch, float *ia, float *ib);
#endif
