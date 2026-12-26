#ifndef __SIM_ADXL345_H
#define __SIM_ADXL345_H
// The ADXL345 on the board's SPI bus (sim_adxl345.c)

#include <stdint.h>

void adxl345_spi(uint8_t receive_data, uint8_t len, uint8_t *data);

#endif // sim_adxl345.h
