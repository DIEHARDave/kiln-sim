// Klipper's tmcuart commands with a TMC2209 answering, in place of
// Klipper's src/tmcuart.c (mcu/build.sh puts this file there): the real
// one moves the UART's bits on two pins; here a whole request is decoded
// and answered at once, by a stand-in for the driver's registers. Only
// what Klipper's host code (klippy/extras/tmc2209.py, tmc_uart.py) asks of
// it: registers keep what is written, IFCNT counts the writes, no faults.
// The step size is not modeled: the world's extruder (src/emu/world.js)
// takes Kiln's 16 microsteps.
//
// Copyright (C) 2026  Hunter Laux
// This file may be distributed under the terms of the GNU GPLv3 license.

#include <string.h> // memset
#include "basecmd.h" // oid_alloc
#include "command.h" // DECL_COMMAND
#include "sched.h" // DECL_TASK

enum { GCONF = 0x00, GSTAT = 0x01, IFCNT = 0x02, IOIN = 0x06,
       IHOLD_IRUN = 0x10, CHOPCONF = 0x6c, DRV_STATUS = 0x6f };

struct tmcuart_s {
    uint8_t report, read_len, addr;
    uint8_t reply[10];
    uint32_t regs[128];
};

static struct task_wake tmcuart_wake;

static uint8_t
crc8(const uint8_t *d, int n)
{
    uint8_t crc = 0;
    while (n--) {
        uint8_t b = *d++;
        for (int i = 0; i < 8; i++, b >>= 1)
            crc = (crc >> 7) ^ (b & 1) ? (crc << 1) ^ 0x07 : crc << 1;
    }
    return crc;
}

// Bytes as the line carries them: 10 bits each, a start bit (0), the byte
// from its lowest bit, a stop bit (1)
static void
encode(uint8_t *out, const uint8_t *in, int n)
{
    memset(out, 0, (n * 10 + 7) / 8);
    for (int i = 0; i < n; i++) {
        uint32_t w = (in[i] << 1) | 0x200;
        for (int b = 0; b < 10; b++)
            if (w & (1 << b))
                out[(i * 10 + b) >> 3] |= 1 << ((i * 10 + b) & 7);
    }
}

static int
decode(uint8_t *out, const uint8_t *in, int len)
{
    int n = len * 8 / 10;
    for (int i = 0; i < n; i++) {
        uint32_t w = 0;
        for (int b = 0; b < 10; b++)
            w |= ((in[(i * 10 + b) >> 3] >> ((i * 10 + b) & 7)) & 1) << b;
        if ((w & 0x201) != 0x200)
            return -1;
        out[i] = w >> 1;
    }
    return n;
}

void
command_config_tmcuart(uint32_t *args)
{
    struct tmcuart_s *t = oid_alloc(args[0], command_config_tmcuart
                                    , sizeof(*t));
    // The TMC2209's values at power-up (datasheet)
    t->regs[GCONF] = 0x00000041;
    t->regs[GSTAT] = 0x00000001;
    t->regs[IOIN] = 0x21000040;
    t->regs[CHOPCONF] = 0x10000053;
}
DECL_COMMAND(command_config_tmcuart,
             "config_tmcuart oid=%c rx_pin=%u pull_up=%c"
             " tx_pin=%u bit_time=%u");

void
command_tmcuart_send(uint32_t *args)
{
    struct tmcuart_s *t = oid_lookup(args[0], command_config_tmcuart);
    if (t->report)
        return;
    uint8_t write_len = args[1];
    uint8_t *write = command_decode_ptr(args[2]);
    if (write_len > sizeof(t->reply) || args[3] > sizeof(t->reply))
        shutdown("tmcuart data too large");
    uint8_t m[8];
    int n = decode(m, write, write_len);
    t->read_len = 0;
    if ((n == 4 || n == 8) && (m[0] & 0x0f) == 0x05 && m[1] == t->addr
        && crc8(m, n - 1) == m[n - 1]) {
        uint8_t reg = m[2] & 0x7f;
        if (n == 8 && m[2] & 0x80) {
            uint32_t v = m[3] << 24 | m[4] << 16 | m[5] << 8 | m[6];
            if (reg == GSTAT)
                t->regs[GSTAT] &= ~v; // write 1 to clear
            else if (reg != IFCNT && reg != IOIN && reg != DRV_STATUS)
                t->regs[reg] = v;
            t->regs[IFCNT] = (t->regs[IFCNT] + 1) & 0xff;
        } else if (n == 4 && args[3] == sizeof(t->reply)) {
            // CS_ACTUAL: the run current's setting
            t->regs[DRV_STATUS] = (t->regs[IHOLD_IRUN] >> 8 & 0x1f) << 16;
            uint32_t v = t->regs[reg];
            uint8_t r[8] = { 0x05, 0xff, reg, v >> 24, v >> 16, v >> 8, v };
            r[7] = crc8(r, 7);
            encode(t->reply, r, 8);
            t->read_len = args[3];
        }
    }
    t->report = 1;
    sched_wake_task(&tmcuart_wake);
}
DECL_COMMAND(command_tmcuart_send, "tmcuart_send oid=%c write=%*s read=%c");

void
tmcuart_task(void)
{
    if (!sched_check_wake(&tmcuart_wake))
        return;
    uint8_t oid;
    struct tmcuart_s *t;
    foreach_oid(oid, t, command_config_tmcuart) {
        if (!t->report)
            continue;
        t->report = 0;
        sendf("tmcuart_response oid=%c read=%*s", oid, t->read_len, t->reply);
    }
}
DECL_TASK(tmcuart_task);
