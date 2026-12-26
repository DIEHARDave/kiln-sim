// Klipper's MCU code in WebAssembly (kiln-sim mcu/board/): an ADXL345 on
// the board's SPI bus, for a board that is only that (the FLSun V400's
// accelerometer, a USB board of its own: SPI1, PA4 its chip select). Its
// registers as Klipper's adxl345.py and sensor_adxl345.c use them: DEVID,
// BW_RATE, POWER_CTL, DATA_FORMAT, FIFO_CTL, the data and FIFO_STATUS. In
// measure mode (POWER_CTL bit 3) with the FIFO streaming it takes a sample
// at the BW_RATE rate on the board's clock into its 32-entry FIFO: the
// acceleration the host sets (wasm_set_accel, in LSB at full resolution,
// 3.9 mg/LSB) with a little noise. An overrun drops the oldest, as the
// chip's stream mode does.
//
// This file may be distributed under the terms of the GNU GPLv3 license.

#include <stdint.h>
#include "autoconf.h" // CONFIG_CLOCK_FREQ
#include "sim_adxl345.h"

#ifdef __EMSCRIPTEN__
#include <emscripten/emscripten.h>
#define EXPORT EMSCRIPTEN_KEEPALIVE
#else
#define EXPORT
#endif

uint64_t wasm_clock64(void); // timer.c

#define R_DEVID       0x00
#define R_BW_RATE     0x2C
#define R_POWER_CTL   0x2D
#define R_DATA_FORMAT 0x31
#define R_DATAX0      0x32
#define R_FIFO_CTL    0x38
#define R_FIFO_STATUS 0x39
#define FIFO_N 32

static uint8_t regs[64] = { [R_DEVID] = 0xE5, [R_BW_RATE] = 0x0A };
static int16_t fifo[FIFO_N][3];
static uint8_t fifo_head, fifo_count;
static int16_t accel[3] = { 0, 0, 256 }; // at rest, flat: 1 g on Z
static uint64_t next_sample;              // the clock at the next sample (0: not sampling)
static uint32_t noise_state = 0x12345678;

// The acceleration the chip feels, in LSB (full resolution: 3.9 mg/LSB)
EXPORT void wasm_set_accel(int x, int y, int z)
{
    accel[0] = x; accel[1] = y; accel[2] = z;
}

static int
noise(void)
{
    noise_state = noise_state * 1103515245u + 12345u;
    return (int)((noise_state >> 16) % 5) - 2; // +-2 LSB
}

static int
sampling(void)
{
    return (regs[R_POWER_CTL] & 0x08) && (regs[R_FIFO_CTL] & 0xC0);
}

static uint64_t
sample_ticks(void)
{
    // BW_RATE's rate code: 0x0F 3200 Hz, each step below halves it
    uint32_t code = regs[R_BW_RATE] & 0x0F;
    uint32_t shift = 15 - code;
    uint64_t hz_x100 = 320000 >> shift;
    if (!hz_x100)
        hz_x100 = 1;
    return (uint64_t)CONFIG_CLOCK_FREQ * 100 / hz_x100;
}

// Samples taken since the last look, up to now
static void
catch_up(void)
{
    if (!sampling()) {
        next_sample = 0;
        return;
    }
    uint64_t now = wasm_clock64(), step = sample_ticks();
    if (!next_sample)
        next_sample = now + step;
    while (next_sample <= now) {
        uint8_t slot = (fifo_head + fifo_count) % FIFO_N;
        if (fifo_count == FIFO_N) {
            fifo_head = (fifo_head + 1) % FIFO_N; // stream mode: the oldest goes
            fifo_count--;
        }
        for (int i = 0; i < 3; i++)
            fifo[slot][i] = accel[i] + noise();
        fifo_count++;
        next_sample += step;
    }
}

static uint8_t
read_reg(uint8_t reg)
{
    if (reg == R_FIFO_STATUS)
        return fifo_count;
    return regs[reg & 0x3F];
}

static void
write_reg(uint8_t reg, uint8_t val)
{
    reg &= 0x3F;
    if (reg == R_DEVID || reg == R_FIFO_STATUS || (reg >= R_DATAX0 && reg < R_FIFO_CTL))
        return; // read only
    regs[reg] = val;
    if (reg == R_FIFO_CTL && !(val & 0xC0))
        fifo_count = 0; // bypass mode empties the FIFO
    if (reg == R_POWER_CTL || reg == R_FIFO_CTL || reg == R_BW_RATE)
        next_sample = 0;
}

// One SPI transfer with the chip selected: its first byte the address (bit
// 7 read, bit 6 multi-byte), the rest data. Reading DATAX0 pops a sample
void
adxl345_spi(uint8_t receive_data, uint8_t len, uint8_t *data)
{
    if (!len)
        return;
    catch_up();
    uint8_t cmd = data[0], reg = cmd & 0x3F;
    int read = cmd & 0x80, multi = cmd & 0x40;
    int16_t sample[3] = { 0, 0, 0 };
    int popped = 0;
    if (receive_data)
        data[0] = 0;
    for (uint8_t i = 1; i < len; i++) {
        uint8_t r = multi ? (uint8_t)(reg + i - 1) : reg;
        if (read) {
            uint8_t v;
            if (r >= R_DATAX0 && r < R_FIFO_CTL) {
                if (!popped) {
                    popped = 1;
                    if (fifo_count) {
                        for (int k = 0; k < 3; k++)
                            sample[k] = fifo[fifo_head][k];
                    }
                }
                int axis = (r - R_DATAX0) / 2;
                v = (r - R_DATAX0) & 1 ? (uint8_t)((uint16_t)sample[axis] >> 8) : (uint8_t)sample[axis];
            } else {
                v = read_reg(r);
            }
            if (receive_data)
                data[i] = v;
        } else {
            write_reg(r, data[i]);
        }
    }
    // the sample leaves the FIFO once read (FIFO_STATUS in the same burst
    // still counts it, as Klipper's read expects)
    if (popped && fifo_count) {
        fifo_head = (fifo_head + 1) % FIFO_N;
        fifo_count--;
    }
}
