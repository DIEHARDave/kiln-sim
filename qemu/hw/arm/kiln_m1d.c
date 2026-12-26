/*
 * Kiln simulator: the Sovol M1D's boards.
 *
 * Seven boards on one CAN bus (1 Mbit/s), all running Klipper:
 *   kiln-m1d-mcu     STM32F407: the USB-to-CAN bridge (Klipper's gs_usb on
 *                    the OTG FS core, the bus on CAN1 PB8/PB9), the Y
 *                    endstop and the light
 *   kiln-m1d-main    STM32F407: the motion board (two X carriages, two Y
 *                    and four Z motors, all TMC2209) and the bed
 *   kiln-m1d-t0      STM32F103: the fixed toolhead (T0): extruder, its Z
 *                    lift, hotend, the LDC1612 eddy probe, LIS2DW, fans
 *   kiln-m1d-flex    STM32F103: the changer's toolhead (T1-T6): extruder,
 *                    LIS2DW, fan, the nozzle lock's switch
 *   kiln-m1d-nozzle  STM32F103: the six nozzles' heaters, fans and dock
 *                    switches, the auxiliary and exhaust fans
 *   kiln-m1d-feed    STM32F103: the filament feeder (channel selector, feed
 *                    motor, six filament switches and motion sensors)
 *   kiln-m1d-chamber STM32F103: the optional chamber heater
 *
 * Klipper is built for a boot loader in front of it (8 KiB on the F103s,
 * 32 KiB on the F407s, Klipper's defaults). KILN_FLASH=FILE is a board's
 * whole flash, loader and Klipper: the core starts in the loader, and what
 * is programmed is written back to FILE. Without it, -kernel is Klipper
 * alone, and the core starts there, as the loader's jump would.
 * The chips' pins are the ones in Sovol's stock configuration.
 *
 * The boards run in lockstep only (the bridge page, kiln_common.h). Their
 * link is not a UART: the page's byte rings carry 16-byte frames laid out
 * as Linux's struct can_frame, the pad byte naming the wire (M1D_WIRE_*):
 * the CAN bus, or the bridge's USB cable. The host joins the boards' CAN
 * wires and is the Linux end of the USB cable (can0; or the loader's serial
 * port, up to 8 bytes in a frame, when the board is in its boot loader).
 *
 * The world between the boards is the host's too: a board publishes its
 * motors' positions (EV_POSITION) and takes its switches (IN_GPIO_LEVEL)
 * and sensors (IN_VALUE) from there.
 *
 * Not modeled: the bus's arbitration and errors (each board sends at the
 * wire's pace, as if alone), the accelerometers' vibration (they read
 * gravity), the feeder's lights.
 *
 * This file may be distributed under the terms of the GNU GPL v2 or later.
 * SPDX-License-Identifier: GPL-2.0-or-later
 */

#include "qemu/osdep.h"
#include <math.h>
#include "qemu/units.h"
#include "qapi/error.h"
#include "qemu/error-report.h"
#include "qemu/log.h"
#include "qemu/timer.h"
#include "hw/core/boards.h"
#include "hw/core/qdev-properties.h"
#include "hw/core/qdev-clock.h"
#include "hw/core/clock.h"
#include "hw/core/irq.h"
#include "hw/arm/armv7m.h"
#include "hw/arm/boot.h"
#include "hw/arm/machines-qom.h"
#include "target/arm/cpu.h"
#include "exec/icount.h"
#include "system/address-spaces.h"
#include "system/system.h"
#include "system/reset.h"
#include "system/runstate.h"
#include "kiln_common.h"

#define FLASH_BASE      0x08000000
#define SRAM_BASE       0x20000000
#define APP_F1          0x2000      /* Klipper in the flash, after the boot loader */
#define APP_F4          0x8000
#define PERIPH_BASE     0x40000000
#define PERIPH_SIZE     0x20000000
#define IWDG_BASE       0x40003000
#define CAN1_BASE       0x40006400
#define I2C2_BASE       0x40005800
#define DWT_BASE        0xe0001000
#define NUM_IRQ         96
#define NPORTS          9

/* The wires a frame can be on (its pad byte) */
#define M1D_WIRE_CAN    0
#define M1D_WIRE_USB    1
#define M1D_WIRE_SERIAL 2

#define EV_POSITION     20      /* index the motor, value its position (float, mm) */
#define EV_AIR          21      /* the chamber's air (float, C) */
#define EV_USB          22      /* the bridge's USB device: its product id, 0 gone */
/* IN_VALUE units */
#define IV_MOTOR        0       /* index a motor: move it by hand to value (float, mm) */
#define IV_EDDY         1       /* the eddy coil's frequency (float, Hz) */
#define IV_AMBIENT      2       /* the room (float, C) */

/****************************************************************
 * The boards
 ****************************************************************/

#define P(port, pin) (((port) - 'A') * 16 + (pin))
#define NOPIN 0xff
#define PORT(p) ((p) >> 4)
#define PIN(p)  ((p) & 15)
#define BIT_OF(p) (1u << PIN(p))

/* A TMC2209 and its motor. fwd: the dir pin's level for a move Klipper
 * counts up. The enable pins are all active low, the UART addresses 3. */
typedef struct {
    const char *name;
    uint8_t step, dir, fwd, enable, uart;
    double rotation;            /* mm a turn (200 full steps) */
    double min, max, start;     /* its hard stops and where it stands at power on */
} MotorDef;

typedef struct {
    double t[3], r[3], pullup;
} NtcDef;

typedef struct {
    uint8_t heater, sensor;     /* heater NOPIN: a bare thermistor */
    const NtcDef *ntc;
    double power, c_block, c_sensor, g, loss;
    double wall;                /* what the sensor's side loses to the room */
    bool block;                 /* heater NOPIN: it sits on heater 0's block */
} HeaterDef;

typedef struct {
    uint8_t pwm, tach;
    double rpm;                 /* at full speed; two pulses a turn */
} FanDef;

typedef struct {
    const char *name, *desc, *cpu;
    bool f4;
    uint64_t hz;
    uint32_t flash, sram;
    const MotorDef *motors;
    const HeaterDef *heaters;
    const FanDef *fans;
    int nmotors, nheaters, nfans;
    bool usb;                   /* the USB-to-CAN bridge */
    bool eddy;                  /* the LDC1612 on I2C2 */
    bool air;                   /* heater 0's sensor is in the chamber's air */
    uint8_t acc_cs, acc_clk, acc_mosi, acc_miso;    /* the LIS2DW */
} M1dBoard;

/* The printer's thermistor tables (temperature, ohms) and pull-ups */
static const NtcDef ntc_bed = { { 25, 50, 100 }, { 100000, 18085.4, 4720.6 }, 4700 };
static const NtcDef ntc_t0 = { { 25, 100, 220 }, { 110000, 7008, 435 }, 11500 };
static const NtcDef ntc_nozzle = { { 25, 100, 220 }, { 100000, 7008, 435 }, 11500 };

#define FREE 1e9
static const MotorDef motors_main[] = {
    { "x", P('E', 3), P('E', 2), 0, P('E', 5), P('E', 4), 39.0, -13.5, 374.5, 60.0 },
    { "x1", P('D', 3), P('D', 2), 0, P('D', 5), P('D', 4), 39.0, -13.5, 374.5, 330.0 },
    { "y", P('A', 6), P('A', 7), 0, P('A', 4), P('A', 5), 39.0, -2.0, 361.0, 120.0 },
    { "y1", P('C', 6), P('D', 15), 1, P('C', 8), P('C', 7), 39.0, -2.0, 361.0, 120.0 },
    { "z", P('B', 3), P('D', 7), 1, P('E', 1), P('E', 0), 4.0, -6.0, 362.0, 20.3 },
    { "z1", P('C', 11), P('C', 10), 1, P('D', 0), P('C', 12), 4.0, -6.0, 362.0, 19.8 },
    { "z2", P('A', 8), P('C', 9), 1, P('A', 10), P('A', 9), 4.0, -6.0, 362.0, 20.1 },
    { "z3", P('D', 9), P('D', 8), 1, P('D', 11), P('D', 10), 4.0, -6.0, 362.0, 20.0 },
};
static const HeaterDef heaters_main[] = {
    { P('D', 12), P('C', 5), &ntc_bed, 800.0, 1500.0, 60.0, 20.0, 5.0 },
};

#define HOTEND 60.0, 5.33, 2.43, 0.526, 0.12
static const MotorDef motors_t0[] = {
    { "e", P('A', 8), P('A', 9), 0, P('A', 11), P('A', 12), 9.64, -FREE, FREE, 0.0 },
    { "lift", P('A', 15), P('B', 3), 0, P('B', 4), P('B', 5), 0.914, -5.2, 0.5, -2.0 },
};
static const HeaterDef heaters_t0[] = {
    { P('B', 7), P('A', 5), &ntc_t0, HOTEND },
    { NOPIN, P('A', 3), &ntc_t0, 0, 1, 1, 0, 0 },
};
static const FanDef fans_t0[] = {
    { P('A', 6), P('A', 1), 9000 },
    { P('A', 7), P('A', 2), 8000 },
};

static const MotorDef motors_flex[] = {
    { "e", P('A', 8), P('A', 9), 0, P('A', 11), P('A', 12), 9.64, -FREE, FREE, 0.0 },
};
static const FanDef fans_flex[] = {
    { P('A', 7), P('A', 2), 8000 },
};

/* Nozzle_1 to Nozzle_6 */
static const HeaterDef heaters_nozzle[] = {
    { P('A', 9), P('C', 5), &ntc_nozzle, HOTEND },
    { P('A', 8), P('C', 4), &ntc_nozzle, HOTEND },
    { P('C', 9), P('C', 3), &ntc_nozzle, HOTEND },
    { P('C', 8), P('C', 2), &ntc_nozzle, HOTEND },
    { P('C', 7), P('C', 1), &ntc_nozzle, HOTEND },
    { P('C', 6), P('C', 0), &ntc_nozzle, HOTEND },
};
static const FanDef fans_nozzle[] = {
    { P('D', 15), P('D', 13), 9000 },
    { P('D', 14), P('D', 12), 9000 },
    { P('B', 1), P('E', 9), 9000 },
    { P('B', 0), P('A', 6), 9000 },
    { P('A', 3), P('A', 1), 9000 },
    { P('A', 2), P('A', 0), 9000 },
    { P('A', 7), P('E', 11), 5000 },    /* the auxiliary fan */
    { P('E', 14), P('E', 13), 5000 },   /* the exhaust fan */
};

static const MotorDef motors_feed[] = {
    { "selector", P('A', 15), P('B', 3), 0, P('B', 4), P('B', 5), 14.21, -1.0, 62.0, 12.0 },
    { "feed", P('A', 8), P('A', 9), 0, P('A', 11), P('A', 12), 8.799, -FREE, FREE, 0.0 },
};

/* The chamber heater: its block is the heater in its duct (the outlet
 * sensor sits there), what it warms the chamber's air (TH1), which loses
 * heat through the walls. 60 C takes about ten minutes: a guess. */
static const NtcDef ntc_chamber = { { 25, 50, 80 }, { 103000, 30000, 20500 }, 20000 };
static const NtcDef ntc_outlet = { { 25, 150, 250 }, { 100000, 1641.9, 226.15 }, 20000 };
static const HeaterDef heaters_chamber[] = {
    { P('A', 0), P('A', 5), &ntc_chamber, 400.0, 300.0, 5000.0, 6.0, 0, .wall = 4.0 },
    { NOPIN, P('A', 4), &ntc_outlet, .block = true },
};

#define F407 .cpu = "cortex-m4", .f4 = true, .hz = 168000000, .flash = 512 * KiB, .sram = 128 * KiB
#define F103 .cpu = "cortex-m3", .hz = 72000000, .flash = 512 * KiB, .sram = 64 * KiB
#define NO_ACC .acc_cs = NOPIN
#define LIS2DW .acc_cs = P('B', 12), .acc_clk = P('B', 13), .acc_mosi = P('B', 15), \
               .acc_miso = P('B', 14)

static const M1dBoard board_mcu = {
    .name = "mcu", .desc = "Kiln simulator: Sovol M1D USB-to-CAN bridge board (STM32F407)",
    F407, .usb = true, NO_ACC,
};
static const M1dBoard board_main = {
    .name = "main", .desc = "Kiln simulator: Sovol M1D motion board (STM32F407)",
    F407, .motors = motors_main, .nmotors = ARRAY_SIZE(motors_main),
    .heaters = heaters_main, .nheaters = ARRAY_SIZE(heaters_main), NO_ACC,
};
static const M1dBoard board_t0 = {
    .name = "t0", .desc = "Kiln simulator: Sovol M1D T0 toolhead (STM32F103)",
    F103, .motors = motors_t0, .nmotors = ARRAY_SIZE(motors_t0),
    .heaters = heaters_t0, .nheaters = ARRAY_SIZE(heaters_t0),
    .fans = fans_t0, .nfans = ARRAY_SIZE(fans_t0), .eddy = true, LIS2DW,
};
static const M1dBoard board_flex = {
    .name = "flex", .desc = "Kiln simulator: Sovol M1D T1-T6 toolhead (STM32F103)",
    F103, .motors = motors_flex, .nmotors = ARRAY_SIZE(motors_flex),
    .fans = fans_flex, .nfans = ARRAY_SIZE(fans_flex), LIS2DW,
};
static const M1dBoard board_nozzle = {
    .name = "nozzle", .desc = "Kiln simulator: Sovol M1D nozzle heater board (STM32F103)",
    F103, .heaters = heaters_nozzle, .nheaters = ARRAY_SIZE(heaters_nozzle),
    .fans = fans_nozzle, .nfans = ARRAY_SIZE(fans_nozzle), NO_ACC,
};
static const M1dBoard board_feed = {
    .name = "feed", .desc = "Kiln simulator: Sovol M1D filament feeder (STM32F103)",
    F103, .motors = motors_feed, .nmotors = ARRAY_SIZE(motors_feed), NO_ACC,
};
static const M1dBoard board_chamber = {
    .name = "chamb", .desc = "Kiln simulator: Sovol M1D chamber heater board (STM32F103)",
    F103, .heaters = heaters_chamber, .nheaters = ARRAY_SIZE(heaters_chamber), .air = true, NO_ACC,
};

static const M1dBoard *board;
static ARMv7MState armv7m;
static MemoryRegion flash, flash_alias, sram, sysmem;

static int64_t now_ns(void)
{
    return qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL);
}

/****************************************************************
 * Peripheral registers without a model: a sparse store
 ****************************************************************/

static GHashTable *regs, *touched;
static MemoryRegion periph_mr;

static uint32_t store_get(hwaddr a)
{
    return GPOINTER_TO_UINT(g_hash_table_lookup(regs, GUINT_TO_POINTER(a)));
}

static void store_set(hwaddr a, uint32_t v)
{
    g_hash_table_insert(regs, GUINT_TO_POINTER(a), GUINT_TO_POINTER(v));
}

static void log_block(hwaddr a, bool write)
{
    hwaddr block = a & ~0x3ffULL;
    if (!g_hash_table_contains(touched, GUINT_TO_POINTER(block))) {
        g_hash_table_add(touched, GUINT_TO_POINTER(block));
        qemu_log_mask(LOG_UNIMP, "kiln-m1d %s: first %s in peripheral block 0x%08"
                      HWADDR_PRIx " (at 0x%08" HWADDR_PRIx ")\n", board->name,
                      write ? "write" : "read", block, a);
    }
}

static uint64_t periph_read(void *opaque, hwaddr off, unsigned size)
{
    hwaddr a = PERIPH_BASE + off;
    log_block(a, false);
    return store_get(a & ~3ULL) >> ((a & 3) * 8);
}

static void periph_write(void *opaque, hwaddr off, uint64_t val, unsigned size)
{
    hwaddr a = PERIPH_BASE + off;
    log_block(a, true);
    if (size == 4) {
        store_set(a, val);
    } else {
        uint32_t mask = (size == 2 ? 0xffff : 0xff) << ((a & 3) * 8);
        uint32_t v = store_get(a & ~3ULL);
        store_set(a & ~3ULL, (v & ~mask) | ((val << ((a & 3) * 8)) & mask));
    }
}

static const MemoryRegionOps periph_ops = {
    .read = periph_read,
    .write = periph_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .valid = { .min_access_size = 1, .max_access_size = 4 },
};

/****************************************************************
 * RCC: the ready bits the clock setup waits for (CR and CFGR's bits sit
 * in the same places on both chips; CFGR at 0x04 or 0x08)
 ****************************************************************/

static MemoryRegion rcc_mr;

static hwaddr rcc_base(void)
{
    return board->f4 ? 0x40023800 : 0x40021000;
}

static uint64_t rcc_read(void *opaque, hwaddr off, unsigned size)
{
    uint32_t v = store_get(rcc_base() + off);
    if (off == 0x00) {          /* HSIRDY, HSERDY, PLLRDY follow their ON bits */
        v |= (v & 1) << 1;
        v |= (v & (1u << 16)) << 1;
        v |= (v & (1u << 24)) << 1;
    } else if (off == (board->f4 ? 0x08 : 0x04)) {      /* SWS follows SW */
        v = (v & ~0xcu) | ((v & 3) << 2);
    }
    return v;
}

static void rcc_write(void *opaque, hwaddr off, uint64_t val, unsigned size)
{
    store_set(rcc_base() + off, val);
}

static const MemoryRegionOps rcc_ops = {
    .read = rcc_read,
    .write = rcc_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .valid = { .min_access_size = 4, .max_access_size = 4 },
};

/****************************************************************
 * The flash and its interface: unlocking, erasing a page (F103) or a
 * sector (F407), programming half words or words. The times are the
 * data sheets' typical ones. The chip stalls code that runs from the
 * flash meanwhile; here it runs on and sees BSY.
 ****************************************************************/

#define FL_KEY1         0x45670123
#define FL_KEY2         0xcdef89ab
#define FL_PG           (1u << 0)
#define FL_ER           (1u << 1)   /* PER, SER */
#define FL_MER          (1u << 2)
#define FL_LOCK         (board->f4 ? 1u << 31 : 1u << 7)
#define FL_STRT         (board->f4 ? 1u << 16 : 1u << 6)
#define FL_BSY          (board->f4 ? 1u << 16 : 1u << 0)
#define FL_ERRORS       (board->f4 ? 0xf2u : 0x14u)
#define FL_NOT_ERASED   (board->f4 ? 1u << 7 : 1u << 2)     /* PGSERR, PGERR */
#define FL_EOP          (board->f4 ? 1u << 0 : 1u << 5)

static struct {
    MemoryRegion mr;
    uint8_t *mem;
    int fd;                     /* KILN_FLASH, or -1 */
    uint32_t acr, sr, cr, ar;
    int keys;                   /* the unlock sequence: -1 failed until a reset */
    int64_t busy;               /* until then */
    uint32_t dirty, dirty_end;  /* not yet in the file */
} fl = { .fd = -1 };

static void flash_save(void)
{
    if (fl.fd >= 0 && fl.dirty < fl.dirty_end) {
        size_t n = fl.dirty_end - fl.dirty;
        if (pwrite(fl.fd, fl.mem + fl.dirty, n, fl.dirty) != (ssize_t)n) {
            error_report("kiln-m1d %s: KILN_FLASH: %s", board->name, strerror(errno));
        }
    }
    fl.dirty = UINT32_MAX;
    fl.dirty_end = 0;
}

static void flash_changed(uint32_t at, uint32_t n)
{
    memory_region_set_dirty(&flash, at, n);
    fl.dirty = MIN(fl.dirty, at);
    fl.dirty_end = MAX(fl.dirty_end, at + n);
}

static void flash_busy(int64_t ns)
{
    fl.busy = MAX(fl.busy, now_ns()) + ns;
    fl.sr |= FL_EOP;
}

static void flash_erase(void)
{
    uint32_t at = 0, n = board->flash;
    int64_t ns = board->f4 ? 8000LL * SCALE_MS : 20 * SCALE_MS;
    if (!(fl.cr & FL_MER) && board->f4) {
        unsigned s = (fl.cr >> 3) & 15;
        at = s < 4 ? s * 16 * KiB : s == 4 ? 64 * KiB : (s - 4) * 128 * KiB;
        n = s < 4 ? 16 * KiB : s == 4 ? 64 * KiB : 128 * KiB;
        ns = (s < 4 ? 250 : s == 4 ? 550 : 1000) * SCALE_MS;
    } else if (!(fl.cr & FL_MER)) {
        n = board->flash < 256 * KiB ? KiB : 2 * KiB;
        at = (fl.ar - FLASH_BASE) & ~(n - 1);
    }
    if (at >= board->flash) {
        qemu_log_mask(LOG_GUEST_ERROR, "kiln-m1d %s: erase past the flash\n", board->name);
        return;
    }
    memset(fl.mem + at, 0xff, n);
    flash_changed(at, n);
    flash_save();
    flash_busy(ns);
}

static uint64_t flash_reg_read(void *opaque, hwaddr off, unsigned size)
{
    switch (off) {
    case 0x00:
        return fl.acr;
    case 0x0c:
        return (fl.sr & ~FL_BSY) | (now_ns() < fl.busy ? FL_BSY : 0);
    case 0x10:
        return fl.cr;
    case 0x14:
        return board->f4 ? 0x0fffaaec : 0;      /* OPTCR: not protected */
    case 0x1c:
        return board->f4 ? 0 : 0x03fffffc;      /* OBR */
    case 0x20:
        return board->f4 ? 0 : 0xffffffff;      /* WRPR */
    }
    return 0;
}

static void flash_reg_write(void *opaque, hwaddr off, uint64_t val, unsigned size)
{
    switch (off) {
    case 0x00:
        fl.acr = val;
        break;
    case 0x04:
        if ((fl.cr & FL_LOCK) && fl.keys >= 0) {
            fl.keys = val == (fl.keys ? FL_KEY2 : FL_KEY1) ? fl.keys + 1 : -1;
            if (fl.keys == 2) {
                fl.keys = 0;
                fl.cr &= ~FL_LOCK;
            }
        }
        break;
    case 0x0c:
        fl.sr &= ~(val & (FL_ERRORS | FL_EOP));
        break;
    case 0x10:
        if (fl.cr & FL_LOCK) {
            break;
        }
        fl.cr = val & ~FL_STRT;
        if (val & FL_LOCK) {
            flash_save();
        } else if ((val & FL_STRT) && (val & (FL_ER | FL_MER))) {
            flash_erase();
        }
        break;
    case 0x14:
        if (!board->f4) {
            fl.ar = val;
        }
        break;
    }
}

static const MemoryRegionOps flash_reg_ops = {
    .read = flash_reg_read,
    .write = flash_reg_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .valid = { .min_access_size = 4, .max_access_size = 4 },
};

/* a store to the flash's own addresses */
static void flash_program(void *opaque, hwaddr off, uint64_t val, unsigned size)
{
    unsigned width = board->f4 ? 1u << ((fl.cr >> 8) & 3) : 2;
    if ((fl.cr & FL_LOCK) || !(fl.cr & FL_PG) || size != width) {
        qemu_log_mask(LOG_GUEST_ERROR, "kiln-m1d %s: write to the flash at 0x%"
                      HWADDR_PRIx " (CR 0x%x)\n", board->name, off, fl.cr);
        fl.sr |= FL_NOT_ERASED;
        return;
    }
    uint8_t *p = fl.mem + off;
    for (unsigned i = 0; !board->f4 && i < size; i++) {
        if (p[i] != 0xff && val) {              /* (the F103 checks first) */
            fl.sr |= FL_NOT_ERASED;
            return;
        }
    }
    for (unsigned i = 0; i < size; i++) {
        p[i] &= val >> (8 * i);
    }
    flash_changed(off, size);
    flash_busy(board->f4 ? 16 * SCALE_US : 52 * SCALE_US);
}

static uint64_t flash_data_read(void *opaque, hwaddr off, unsigned size)
{
    return ldn_le_p(fl.mem + off, size);
}

static const MemoryRegionOps flash_data_ops = {
    .read = flash_data_read,
    .write = flash_program,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .valid = { .min_access_size = 1, .max_access_size = 4 },
    .impl = { .min_access_size = 1, .max_access_size = 4 },
};

static void flash_reset(void)
{
    flash_save();
    fl.acr = board->f4 ? 0 : 0x30;
    fl.sr = 0;
    fl.cr = FL_LOCK;
    fl.ar = 0;
    fl.keys = 0;
    fl.busy = 0;
}

/* KILN_FLASH; true: the core starts in the loader */
static bool flash_open(void)
{
    const char *path = getenv("KILN_FLASH");
    if (!path) {
        return false;
    }
    fl.fd = open(path, O_RDWR | O_CLOEXEC);
    if (fl.fd < 0 || pread(fl.fd, fl.mem, board->flash, 0) < 8) {
        error_report("kiln-m1d: KILN_FLASH %s: %s", path, fl.fd < 0 ? strerror(errno) : "empty");
        exit(1);
    }
    return true;
}

/****************************************************************
 * DWT: the cycle counter, Klipper's clock
 ****************************************************************/

static MemoryRegion dwt_mr;
static uint32_t dwt_ctrl;
static int64_t dwt_base_ns;

static uint64_t dwt_read(void *opaque, hwaddr off, unsigned size)
{
    switch (off) {
    case 0x000:
        return dwt_ctrl | (4u << 28);
    case 0x004:
        return (uint32_t)muldiv64(now_ns() - dwt_base_ns, board->hz, NANOSECONDS_PER_SECOND);
    }
    return 0;
}

static void dwt_write(void *opaque, hwaddr off, uint64_t val, unsigned size)
{
    if (off == 0x000) {
        dwt_ctrl = val;
    } else if (off == 0x004) {
        dwt_base_ns = now_ns() - (int64_t)muldiv64(val, NANOSECONDS_PER_SECOND, board->hz);
    }
}

static const MemoryRegionOps dwt_ops = {
    .read = dwt_read,
    .write = dwt_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .valid = { .min_access_size = 4, .max_access_size = 4 },
};

/****************************************************************
 * GPIO. Both chips' layouts, kept as pin masks: what each pin is (output,
 * alternate function, analog, else input), its pull-up, what it drives
 ****************************************************************/

typedef struct {
    uint32_t reg[10];           /* the configuration registers as written */
    uint32_t odr;
    uint32_t out, alt, analog, up;
    uint32_t ext, ext_set;      /* the outside world's levels, and which are set */
    uint32_t steps, uarts, tachs, watched;  /* pins a model follows */
    uint32_t quiet;             /* pins whose levels don't go out as events */
    MemoryRegion mr;
} GpioPort;
static GpioPort gpio[NPORTS];

static bool pin_high(uint8_t p)
{
    return (gpio[PORT(p)].odr >> PIN(p)) & 1;
}

static bool pin_driven(uint8_t p)
{
    return (gpio[PORT(p)].out >> PIN(p)) & 1;
}

/* The STM32F1's CRL and CRH: a nibble a pin, MODE 1:0 and CNF 3:2 */
static void gpio_decode_f1(GpioPort *g)
{
    g->out = g->alt = g->analog = g->up = 0;
    for (int pin = 0; pin < 16; pin++) {
        unsigned c = (g->reg[pin / 8] >> ((pin % 8) * 4)) & 0xf;
        uint32_t bit = 1u << pin;
        if (c & 3) {
            *((c & 8) ? &g->alt : &g->out) |= bit;
        } else if (c == 0) {
            g->analog |= bit;
        } else if (c == 8) {
            g->up |= bit;       /* pulled to what ODR has */
        }
    }
}

/* The STM32F4's MODER and PUPDR: two bits a pin */
static void gpio_decode_f4(GpioPort *g)
{
    g->out = g->alt = g->analog = g->up = 0;
    for (int pin = 0; pin < 16; pin++) {
        unsigned mode = (g->reg[0] >> (pin * 2)) & 3, pull = (g->reg[3] >> (pin * 2)) & 3;
        uint32_t bit = 1u << pin;
        if (mode == 1) {
            g->out |= bit;
        } else if (mode == 2) {
            g->alt |= bit;
        } else if (mode == 3) {
            g->analog |= bit;
        }
        if (pull == 1) {
            g->up |= bit;
        }
    }
}

static void fans_advance(void);
static uint32_t fans_tach(int port);
static uint32_t tmc_uart_levels(int port, uint32_t pins);
static void tmc_uart_edges(int port, uint32_t changed);
static void motor_steps(int port, uint32_t changed);
static void heaters_advance(void);
static void acc_edges(uint32_t changed);
static uint32_t acc_level(int port);

static uint32_t gpio_idr(int port)
{
    GpioPort *g = &gpio[port];
    uint32_t pull = board->f4 ? g->up : g->up & g->odr;
    uint32_t in = (g->ext & g->ext_set) | (pull & ~g->ext_set);
    uint32_t uarts = g->uarts & ~g->out;
    if (uarts) {
        in = (in & ~uarts) | tmc_uart_levels(port, uarts);
    }
    if (g->tachs) {
        in = (in & ~g->tachs) | fans_tach(port);
    }
    if (board->acc_cs != NOPIN && port == PORT(board->acc_miso)) {
        in = (in & ~BIT_OF(board->acc_miso)) | acc_level(port);
    }
    return ((in & ~g->out) | (g->odr & g->out)) & 0xffff;
}

/* The outputs (or the pins' modes) are about to change: the models run on
 * what they were up to now */
static void gpio_set(int port, uint32_t odr)
{
    GpioPort *g = &gpio[port];
    uint32_t changed = (g->odr ^ odr) & g->out;
    if (changed & g->watched) {
        heaters_advance();
        fans_advance();
    }
    g->odr = odr;
    if (!changed) {
        return;
    }
    if (changed & g->steps) {
        motor_steps(port, changed & g->steps);
    }
    if (changed & g->uarts) {
        tmc_uart_edges(port, changed & g->uarts);
    }
    if (board->acc_cs != NOPIN && port == PORT(board->acc_cs)) {
        acc_edges(changed);
    }
    for (uint32_t loud = changed & ~g->quiet; loud; loud &= loud - 1) {
        int pin = ctz32(loud);
        kiln_event(EV_GPIO_LEVEL, port, pin, (odr >> pin) & 1);
    }
}

static uint64_t gpio_read(void *opaque, hwaddr off, unsigned size)
{
    int port = (uintptr_t)opaque;
    GpioPort *g = &gpio[port];
    if (board->f4) {
        switch (off) {
        case 0x10: return gpio_idr(port);
        case 0x14: return g->odr;
        case 0x18: return 0;
        }
        return off < 0x28 ? g->reg[off / 4] : 0;
    }
    switch (off) {
    case 0x00: case 0x04: return g->reg[off / 4];
    case 0x08: return gpio_idr(port);
    case 0x0c: return g->odr;
    }
    return 0;
}

static void gpio_write(void *opaque, hwaddr off, uint64_t val, unsigned size)
{
    int port = (uintptr_t)opaque;
    GpioPort *g = &gpio[port];
    hwaddr odr = board->f4 ? 0x14 : 0x0c, bsrr = board->f4 ? 0x18 : 0x10;
    if (off == bsrr) {          /* set wins */
        gpio_set(port, (g->odr & ~(val >> 16)) | (val & 0xffff));
    } else if (off == odr) {
        gpio_set(port, val & 0xffff);
    } else if (!board->f4 && off == 0x14) {     /* BRR */
        gpio_set(port, g->odr & ~(val & 0xffff));
    } else if (off < (board->f4 ? 0x28 : 0x08) && !(board->f4 && off == 0x10)) {
        heaters_advance();
        fans_advance();
        g->reg[off / 4] = val;
        if (board->f4) {
            gpio_decode_f4(g);
        } else {
            gpio_decode_f1(g);
        }
    }
}

static const MemoryRegionOps gpio_ops = {
    .read = gpio_read,
    .write = gpio_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .valid = { .min_access_size = 2, .max_access_size = 4 },
};

static void host_level(int port, int pin, int level)
{
    if (port < 0 || port >= NPORTS || pin < 0 || pin >= 16) {
        return;
    }
    gpio[port].ext_set |= 1u << pin;
    gpio[port].ext = (gpio[port].ext & ~(1u << pin)) | ((uint32_t)!!level << pin);
}

static void gpio_reset(void)
{
    for (int p = 0; p < NPORTS; p++) {
        GpioPort *g = &gpio[p];
        memset(g->reg, 0, sizeof(g->reg));
        g->odr = 0;
        if (board->f4) {
            g->reg[0] = p == 0 ? 0xa8000000 : p == 1 ? 0x280 : 0;   /* the debug pins */
            g->reg[3] = p == 0 ? 0x64000000 : p == 1 ? 0x100 : 0;
            gpio_decode_f4(g);
        } else {
            g->reg[0] = g->reg[1] = 0x44444444;     /* floating inputs */
            gpio_decode_f1(g);
        }
    }
}

/****************************************************************
 * Frames to and from the host
 ****************************************************************/

typedef struct {
    uint32_t id;                /* as Linux has it: bit 31 extended, bit 30 remote */
    uint8_t dlc, wire, pad[2];
    uint8_t data[8];
} M1dFrame;
QEMU_BUILD_BUG_ON(sizeof(M1dFrame) != 16);

#define FQ_SIZE 512             /* frames */
typedef struct {
    M1dFrame f[FQ_SIZE];
    unsigned head, n;
} FrameQueue;
static FrameQueue can_in, usb_in;   /* the host's frames, not yet on their wire */

static void frame_out(const M1dFrame *f)
{
    const uint8_t *b = (const uint8_t *)f;
    for (int i = 0; i < (int)sizeof(*f); i++) {
        kiln_serial_tx(b[i]);
    }
}

static void fq_push(FrameQueue *q, const M1dFrame *f)
{
    q->f[(q->head + q->n) % FQ_SIZE] = *f;
    q->n++;
}

static bool fq_pop(FrameQueue *q, M1dFrame *f)
{
    if (!q->n) {
        return false;
    }
    *f = q->f[q->head];
    q->head = (q->head + 1) % FQ_SIZE;
    q->n--;
    return true;
}

static void can_kick(void);
static void usb_kick(int64_t ns);

/*
 * The bridge asks this at each of its polls whether the board can take a
 * byte. It never can: the frames are taken here, whole, and go on their
 * wires at the wires' pace.
 */
static int frames_poll(void)
{
    M1dFrame f;
    bool can = false, usb = false;
    while (can_in.n < FQ_SIZE && usb_in.n < FQ_SIZE
           && kiln_serial_rx_take((uint8_t *)&f, sizeof(f)) == sizeof(f)) {
        if (f.wire != M1D_WIRE_CAN) {
            fq_push(&usb_in, &f);
            usb = true;
        } else {
            fq_push(&can_in, &f);
            can = true;
        }
    }
    if (can) {
        can_kick();
    }
    if (usb && board->usb) {
        usb_kick(0);
    }
    return 0;
}

static void frames_receive(uint8_t ch)
{
}

/****************************************************************
 * bxCAN (CAN1): three transmit mailboxes sent in the order they were
 * requested (Klipper sets TXFP), receive FIFO 0 with its three places,
 * the filter banks in 32-bit mask mode (all Klipper uses). A frame takes
 * the wire's time at 1 Mbit/s.
 ****************************************************************/

#define CAN_IRQ_TX      19
#define CAN_IRQ_RX0     20
#define TI_TXRQ         1u
#define TI_RTR          2u
#define TI_IDE          4u
#define IER_TMEIE       (1u << 0)
#define IER_FMPIE0      (1u << 1)
#define CAN_BANKS       28

static struct {
    MemoryRegion mr;
    qemu_irq irq_tx, irq_rx0;
    QEMUTimer *tx_timer, *rx_timer;
    uint32_t mcr, tsr, ier, btr, fmr, fm1r, fs1r, ffa1r, fa1r;
    uint32_t tx[3][4];          /* TIR, TDTR, TDLR, TDHR */
    int order[3], ntx;          /* the mailboxes waiting, oldest first */
    uint32_t rx[3][4];          /* FIFO 0 */
    int rx_n;
    bool overrun;
    int64_t rx_next;            /* when the wire is free for the next frame in */
    uint32_t bank[CAN_BANKS][2];
} can;

static int64_t can_frame_ns(int dlc, bool ext)
{
    /* the frame, the gap after it, and one stuff bit in ten */
    return (int64_t)((ext ? 67 : 47) + 8 * dlc) * 1100;
}

static void can_update(void)
{
    qemu_set_irq(can.irq_rx0, can.rx_n && (can.ier & IER_FMPIE0));
    qemu_set_irq(can.irq_tx, (can.tsr & 0x010101) && (can.ier & IER_TMEIE));
}

static void can_tx_arm(void)
{
    if (can.ntx && !timer_pending(can.tx_timer)) {
        uint32_t *mb = can.tx[can.order[0]];
        timer_mod(can.tx_timer, now_ns() + can_frame_ns(mb[1] & 15, mb[0] & TI_IDE));
    }
}

static void can_tx_done(void *opaque)
{
    int m = can.order[0];
    uint32_t *mb = can.tx[m];
    M1dFrame f = { .dlc = mb[1] & 15, .wire = M1D_WIRE_CAN };
    f.id = (mb[0] & TI_IDE) ? (mb[0] >> 3) | (1u << 31) : mb[0] >> 21;
    f.id |= (mb[0] & TI_RTR) ? 1u << 30 : 0;
    stl_le_p(f.data, mb[2]);
    stl_le_p(f.data + 4, mb[3]);
    frame_out(&f);
    mb[0] &= ~TI_TXRQ;
    can.tsr |= 3u << (8 * m);           /* RQCP, TXOK */
    can.tsr |= 1u << (26 + m);          /* TME */
    can.order[0] = can.order[1];
    can.order[1] = can.order[2];
    can.ntx--;
    can_tx_arm();
    can_update();
}

static bool can_accepts(uint32_t rir)
{
    if (can.fmr & 1) {
        return false;
    }
    for (int b = 0; b < CAN_BANKS; b++) {
        if ((can.fa1r >> b) & 1 && !((rir ^ can.bank[b][0]) & can.bank[b][1])) {
            return true;
        }
    }
    return false;
}

static void can_rx_step(void *opaque)
{
    M1dFrame f;
    int64_t now = now_ns();
    if (now < can.rx_next) {
        timer_mod(can.rx_timer, can.rx_next);
        return;
    }
    if (!fq_pop(&can_in, &f)) {
        return;
    }
    bool ext = f.id >> 31;
    uint32_t rir = ext ? ((f.id & 0x1fffffff) << 3) | TI_IDE : (f.id & 0x7ff) << 21;
    rir |= (f.id >> 30) & 1 ? TI_RTR : 0;
    if (!(can.mcr & 1) && can_accepts(rir)) {
        if (can.rx_n < 3) {
            uint32_t *mb = can.rx[can.rx_n++];
            mb[0] = rir;
            mb[1] = f.dlc;
            mb[2] = ldl_le_p(f.data);
            mb[3] = ldl_le_p(f.data + 4);
        } else {
            if (!can.overrun) {
                qemu_log("kiln-m1d %s: CAN FIFO overrun\n", board->name);
            }
            can.overrun = true;
        }
    }
    can_update();
    if (can_in.n) {
        /* the next frame is in once it has crossed the wire */
        M1dFrame *next = &can_in.f[can_in.head];
        can.rx_next = now + can_frame_ns(next->dlc, next->id >> 31);
        timer_mod(can.rx_timer, can.rx_next);
    } else {
        can.rx_next = now;
    }
}

static void can_kick(void)
{
    if (!timer_pending(can.rx_timer)) {
        timer_mod(can.rx_timer, MAX(now_ns(), can.rx_next));
    }
}

static uint64_t can_read(void *opaque, hwaddr off, unsigned size)
{
    if (off >= 0x180 && off < 0x1b0) {
        return can.tx[(off - 0x180) >> 4][(off >> 2) & 3];
    }
    if (off >= 0x1b0 && off < 0x1c0) {
        return can.rx_n ? can.rx[0][(off >> 2) & 3] : 0;
    }
    if (off >= 0x240 && off < 0x240 + 8 * CAN_BANKS) {
        return can.bank[(off - 0x240) >> 3][(off >> 2) & 1];
    }
    switch (off) {
    case 0x000: return can.mcr;
    case 0x004: return (can.mcr & 3) | (3u << 10);  /* INAK, SLAK; the line recessive */
    case 0x008: return can.tsr;
    case 0x00c: return can.rx_n | (can.rx_n == 3 ? 8 : 0) | (can.overrun ? 16 : 0);
    case 0x014: return can.ier;
    case 0x018: return 0;                           /* ESR: a healthy bus */
    case 0x01c: return can.btr;
    case 0x200: return can.fmr;
    case 0x204: return can.fm1r;
    case 0x20c: return can.fs1r;
    case 0x214: return can.ffa1r;
    case 0x21c: return can.fa1r;
    }
    return 0;
}

static void can_write(void *opaque, hwaddr off, uint64_t val, unsigned size)
{
    if (off >= 0x180 && off < 0x1b0) {
        int m = (off - 0x180) >> 4, r = (off >> 2) & 3;
        can.tx[m][r] = val;
        if (r == 0 && (val & TI_TXRQ) && (can.tsr >> (26 + m)) & 1) {
            can.tsr &= ~((0xffu << (8 * m)) | (1u << (26 + m)));
            can.order[can.ntx++] = m;
            can_tx_arm();
        }
    } else if (off >= 0x240 && off < 0x240 + 8 * CAN_BANKS) {
        can.bank[(off - 0x240) >> 3][(off >> 2) & 1] = val;
    } else {
        switch (off) {
        case 0x000: can.mcr = val; break;
        case 0x008: can.tsr &= ~(val & 0x0f0f0f); break;
        case 0x00c:
            if (val & 0x20 && can.rx_n) {           /* RFOM0 */
                memmove(can.rx[0], can.rx[1], 2 * sizeof(can.rx[0]));
                can.rx_n--;
            }
            if (val & 0x10) {
                can.overrun = false;
            }
            break;
        case 0x014: can.ier = val; break;
        case 0x01c: can.btr = val; break;
        case 0x200: can.fmr = val; break;
        case 0x204: can.fm1r = val; break;
        case 0x20c: can.fs1r = val; break;
        case 0x214: can.ffa1r = val; break;
        case 0x21c: can.fa1r = val; break;
        }
    }
    can_update();
}

static const MemoryRegionOps can_ops = {
    .read = can_read,
    .write = can_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .valid = { .min_access_size = 4, .max_access_size = 4 },
};

static void can_reset(void)
{
    timer_del(can.tx_timer);
    timer_del(can.rx_timer);
    can.mcr = 0x00010002;
    can.tsr = 7u << 26;
    can.ier = 0;
    can.btr = 0x01230000;
    can.fmr = 0x2a1c0e01;
    can.fm1r = can.fs1r = can.ffa1r = can.fa1r = 0;
    can.ntx = can.rx_n = 0;
    can.overrun = false;
    can.rx_next = 0;
    memset(can.tx, 0, sizeof(can.tx));
    can_in.n = 0;
    can_update();
}

/****************************************************************
 * USB OTG FS (the bridge board): Klipper's gs_usb adapter and the printer
 * host at the cable's other end. The core is a Synopsys DWC2 in device
 * mode, modeled as kiln_u1.c's (the U1's toolheads): the Rx FIFO a queue
 * of packets, the Tx FIFOs one buffer an IN endpoint. The host enumerates
 * the board as Linux does, sets it up as the gs_usb driver does when can0
 * comes up, then moves frames: one a bulk packet each way, at most ten
 * sent and not yet echoed (the driver's GS_MAX_TX_URBS).
 ****************************************************************/

#define OTG_BASE        0x50000000
#define OTG_SIZE        0x20000
#define OTG_IRQ         67
#define OTG_EPS         4
#define OTG_TXFIFO      256
#define OTG_RXQ         16
#define EP0_SIZE        16

#define GI_RXFLVL       (1u << 4)
#define GI_USBRST       (1u << 12)
#define GI_ENUMDNE      (1u << 13)
#define GI_IEPINT       (1u << 18)
#define GI_OEPINT       (1u << 19)
#define GI_COMPUTED     (GI_RXFLVL | GI_IEPINT | GI_OEPINT)

#define EP_USBAEP       (1u << 15)
#define EP_NAKSTS       (1u << 17)
#define EP_STALL        (1u << 21)
#define EP_CNAK         (1u << 26)
#define EP_SNAK         (1u << 27)
#define EP_SD0PID       (1u << 28)
#define EP_SODDFRM      (1u << 29)
#define EP_EPDIS        (1u << 30)
#define EP_EPENA        (1u << 31)
#define EP_WRITE_ONLY   (EP_CNAK | EP_SNAK | EP_SD0PID | EP_SODDFRM)

#define INT_XFRC        (1u << 0)
#define INT_EPDISD      (1u << 1)
#define INT_STUP        (1u << 3)

#define PK_OUT          2
#define PK_OUT_DONE     3
#define PK_SETUP_DONE   4
#define PK_SETUP        6

#define USB_STEP_NS     3000            /* the host's turn-around */
#define USB_BYTE_NS     700             /* a byte at 12 Mbit/s, stuffing and all */
#define GS_FRAME        20              /* struct gs_host_frame */
#define GS_TX_MAX       10

typedef struct {
    uint32_t ctl, intr, tsiz;
    uint8_t fifo[OTG_TXFIFO];
    int len;
} OtgIn;

typedef struct {
    uint32_t ctl, intr, tsiz;
} OtgOut;

typedef struct {
    uint32_t sts;
    uint8_t data[64];
    int words, pos;
} OtgRx;

static struct {
    MemoryRegion mr;
    qemu_irq irq;
    QEMUTimer *timer;
    uint32_t gotgctl, gahbcfg, gusbcfg, gintsts, gintmsk, grxfsiz, gccfg, txf[OTG_EPS];
    uint32_t dcfg, dctl, dsts, diepmsk, doepmsk, daintmsk, pcgcctl;
    OtgIn in[OTG_EPS];
    OtgOut out[OTG_EPS];
    OtgRx rx[OTG_RXQ];
    int rx_head, rx_n;
    bool rx_popped;
} otg;

enum { UH_OFF, UH_SETTLE, UH_DATA_IN, UH_STATUS_OUT, UH_DATA_OUT, UH_STATUS_IN, UH_READY };

static struct {
    int phase, req;
    uint8_t setup[8];
    uint8_t buf[256];                   /* a control transfer's data */
    int got, want;
    uint16_t total, product;
    int bulk_in, bulk_out;              /* the endpoints, from its descriptor */
    int unechoed;
} uh;
#define USB_PRODUCT_GS  0x606f          /* the loader's is 0x6177 */

static uint32_t otg_daint(void)
{
    uint32_t d = 0;
    for (int e = 0; e < OTG_EPS; e++) {
        if (otg.in[e].intr & otg.diepmsk) {
            d |= 1u << e;
        }
        if (otg.out[e].intr & otg.doepmsk) {
            d |= 1u << (16 + e);
        }
    }
    return d;
}

static void otg_rx_drop(void)
{
    if (otg.rx_n) {
        otg.rx_head = (otg.rx_head + 1) % OTG_RXQ;
        otg.rx_n--;
    }
    otg.rx_popped = false;
}

static uint32_t otg_gintsts(void)
{
    uint32_t v = otg.gintsts & ~GI_COMPUTED;
    uint32_t pend = otg_daint() & otg.daintmsk;
    if (otg.rx_n > (otg.rx_popped ? 1 : 0)) {
        v |= GI_RXFLVL;
    }
    if (pend & 0xffff) {
        v |= GI_IEPINT;
    }
    if (pend >> 16) {
        v |= GI_OEPINT;
    }
    return v;
}

static void otg_update(void)
{
    qemu_set_irq(otg.irq, (otg.gahbcfg & 1) && (otg_gintsts() & otg.gintmsk));
}

static void usb_kick(int64_t ns)
{
    timer_mod_anticipate_ns(otg.timer, now_ns() + ns);
}

static void otg_rx_push(int ep, int pktsts, const uint8_t *data, int len)
{
    OtgRx *r = &otg.rx[(otg.rx_head + otg.rx_n) % OTG_RXQ];
    r->sts = ep | (len << 4) | (pktsts << 17);
    if (len) {
        memcpy(r->data, data, len);
    }
    r->words = (len + 3) / 4;
    r->pos = 0;
    otg.rx_n++;
}

static void otg_reset(void)
{
    memset(&otg.in, 0, sizeof(otg.in));
    memset(&otg.out, 0, sizeof(otg.out));
    otg.gotgctl = otg.gahbcfg = otg.gintsts = otg.gintmsk = otg.gccfg = 0;
    otg.gusbcfg = 0x00001440;
    otg.grxfsiz = 0x200;
    memset(otg.txf, 0, sizeof(otg.txf));
    otg.dcfg = 0x02200000;
    otg.dctl = 0x2;                     /* SDIS: soft-disconnected */
    otg.dsts = otg.diepmsk = otg.doepmsk = otg.daintmsk = otg.pcgcctl = 0;
    otg.rx_head = otg.rx_n = 0;
    otg.rx_popped = false;
    otg.in[0].ctl = otg.out[0].ctl = EP_USBAEP;
    if (uh.phase != UH_OFF) {
        qemu_log("kiln-m1d: usb: USB disconnect\n");
    }
    kiln_event(EV_USB, 0, 0, 0);
    uh.phase = UH_OFF;
    uh.unechoed = 0;
    usb_in.n = 0;
    timer_del(otg.timer);
    otg_update();
}

static void otg_in_done(int ep, int n)
{
    OtgIn *e = &otg.in[ep];
    n = MIN((n + 3) & ~3, e->len);      /* whole words in the FIFO */
    memmove(e->fifo, e->fifo + n, e->len - n);
    e->len -= n;
    e->ctl &= ~EP_EPENA;
    e->tsiz = 0;
    e->intr |= INT_XFRC;
}

/* The IN packet the firmware queued on an endpoint: its size, or -1 */
static int otg_in_ready(int ep)
{
    OtgIn *e = &otg.in[ep];
    int n = e->tsiz & 0x7ffff;
    return (e->ctl & EP_EPENA) && e->len >= n ? n : -1;
}

static bool otg_out_ready(int ep)
{
    uint32_t c = otg.out[ep].ctl;
    return (c & EP_EPENA) && !(c & EP_NAKSTS) && !(c & EP_STALL)
        && otg.rx_n <= OTG_RXQ - 4;
}

static void otg_out_packet(int ep, const uint8_t *data, int len)
{
    otg_rx_push(ep, PK_OUT, data, len);
    otg_rx_push(ep, PK_OUT_DONE, NULL, 0);
    otg.out[ep].ctl &= ~EP_EPENA;
    otg.out[ep].tsiz = 0;
}

static void usb_setup(uint8_t type, uint8_t request, uint16_t value, uint16_t index,
                      uint16_t length)
{
    uint8_t *s = uh.setup;
    s[0] = type, s[1] = request;
    stw_le_p(s + 2, value);
    stw_le_p(s + 4, index);
    stw_le_p(s + 6, length);
    otg.in[0].ctl &= ~EP_STALL;
    otg.out[0].ctl &= ~EP_STALL;
    otg_rx_push(0, PK_SETUP, s, 8);
    otg_rx_push(0, PK_SETUP_DONE, NULL, 0);
    uh.got = 0;
    uh.want = length;
    uh.phase = !length ? UH_STATUS_IN : (type & 0x80) ? UH_DATA_IN : UH_DATA_OUT;
}

/* Linux's enumeration, then gs_usb's probe and "ip link set can0 up" */
static void usb_request(void)
{
    memset(uh.buf, 0, sizeof(uh.buf));
    switch (uh.req) {
    case 0: usb_setup(0x80, 6, 0x0100, 0, 64); break;           /* device descriptor */
    case 1: usb_setup(0x00, 5, 2, 0, 0); break;                 /* SET_ADDRESS */
    case 2: usb_setup(0x80, 6, 0x0100, 0, 18); break;
    case 3: usb_setup(0x80, 6, 0x0200, 0, 9); break;            /* configuration */
    case 4: usb_setup(0x80, 6, 0x0200, 0, MIN(uh.total, 255)); break;
    case 5: usb_setup(0x00, 9, 1, 0, 0); break;                 /* SET_CONFIGURATION */
    case 6:
        if (uh.product != USB_PRODUCT_GS) {                     /* cdc_acm: DTR, RTS */
            usb_setup(0x21, 0x22, 3, 0, 0);
            break;
        }
        /* HOST_FORMAT */
        stl_le_p(uh.buf, 0x0000beef);
        usb_setup(0x41, 0, 1, 0, 4);
        break;
    case 7: usb_setup(0xc1, 5, 1, 0, 12); break;                /* DEVICE_CONFIG */
    case 8: usb_setup(0xc1, 4, 0, 0, 40); break;                /* BT_CONST */
    case 9: {                                                   /* BITTIMING: as ip shows it */
        static const uint32_t timing[5] = { 5, 6, 4, 1, 3 };
        for (int i = 0; i < 5; i++) {
            stl_le_p(uh.buf + 4 * i, timing[i]);
        }
        usb_setup(0x41, 1, 0, 0, 20);
        break;
    }
    case 10:                                                    /* MODE start */
        stl_le_p(uh.buf, 1);
        usb_setup(0x41, 2, 0, 0, 8);
        break;
    default:
        uh.phase = UH_READY;
        uh.unechoed = 0;
        qemu_log("kiln-m1d: usb: %s up\n", uh.product == USB_PRODUCT_GS ? "gs_usb: can0" : "cdc_acm: ttyACM0");
        kiln_event(EV_USB, 0, 0, uh.product);
        break;
    }
}

static void usb_request_done(bool ok)
{
    if (!ok) {
        qemu_log("kiln-m1d: usb: request %02x %02x stalled\n", uh.setup[0], uh.setup[1]);
        uh.phase = UH_SETTLE;
        uh.req = 0;
        usb_kick(100 * SCALE_MS);
        return;
    }
    if (uh.req == 2) {
        qemu_log("kiln-m1d: usb: New USB device found, idVendor=%04x, idProduct=%04x\n",
                 lduw_le_p(uh.buf + 8), lduw_le_p(uh.buf + 10));
        uh.product = lduw_le_p(uh.buf + 10);
    } else if (uh.req == 3) {
        uh.total = lduw_le_p(uh.buf + 2);
    } else if (uh.req == 4) {
        for (int i = 0; i + 7 <= uh.got && uh.buf[i]; i += uh.buf[i]) {
            if (uh.buf[i + 1] == 5 && (uh.buf[i + 3] & 3) == 2) {
                int ep = uh.buf[i + 2] & 0xf;
                if (ep < OTG_EPS) {
                    *(uh.buf[i + 2] & 0x80 ? &uh.bulk_in : &uh.bulk_out) = ep;
                }
            }
        }
    } else if (uh.req == 6 && uh.product != USB_PRODUCT_GS) {
        uh.req = 10;            /* that's all */
    }
    uh.req++;
    usb_request();
}

/* A bulk IN packet: the loader's bytes; a frame from the bus, or one of ours
 * echoed as sent */
static void gs_frame_in(const uint8_t *p, int n)
{
    if (uh.product != USB_PRODUCT_GS) {
        for (int i = 0; i < n; i += 8) {
            M1dFrame f = { .dlc = MIN(n - i, 8), .wire = M1D_WIRE_SERIAL };
            memcpy(f.data, p + i, f.dlc);
            frame_out(&f);
        }
        return;
    }
    if (n < GS_FRAME) {
        return;
    }
    if (ldl_le_p(p) != 0xffffffff) {
        uh.unechoed = MAX(0, uh.unechoed - 1);
        return;
    }
    M1dFrame f = { .id = ldl_le_p(p + 4), .dlc = p[8], .wire = M1D_WIRE_USB };
    memcpy(f.data, p + 12, 8);
    frame_out(&f);
}

static void usb_host_step(void *opaque)
{
    bool pullup = (otg.gccfg & (1u << 16)) && !(otg.dctl & 2);
    if (uh.phase == UH_OFF) {
        if (pullup) {
            otg.dcfg &= ~(0x7fu << 4);
            otg.dsts = 3 << 1;
            otg.gintsts |= GI_USBRST | GI_ENUMDNE;
            uh.phase = UH_SETTLE;
            uh.req = 0;
            usb_kick(50 * SCALE_MS);
        }
        otg_update();
        return;
    }
    if (!pullup) {
        qemu_log("kiln-m1d: usb: USB disconnect\n");
        uh.phase = UH_OFF;
        kiln_event(EV_USB, 0, 0, 0);
        otg_update();
        return;
    }
    int64_t next = 0;
    int n;
    switch (uh.phase) {
    case UH_SETTLE:
        usb_request();
        next = USB_STEP_NS;
        break;
    case UH_DATA_IN:
        if (otg.in[0].ctl & EP_STALL) {
            usb_request_done(false);
        } else if ((n = otg_in_ready(0)) >= 0) {
            int take = MAX(MIN(n, (int)sizeof(uh.buf) - uh.got), 0);
            memcpy(uh.buf + uh.got, otg.in[0].fifo, take);
            uh.got += take;
            otg_in_done(0, n);
            if (n < EP0_SIZE || uh.got >= uh.want) {
                uh.phase = UH_STATUS_OUT;
            }
            next = USB_STEP_NS + n * USB_BYTE_NS;
        }
        break;
    case UH_STATUS_OUT:
        if (otg_out_ready(0)) {
            otg_out_packet(0, NULL, 0);
        }
        usb_request_done(true);
        next = USB_STEP_NS;
        break;
    case UH_DATA_OUT:
        if (otg.out[0].ctl & EP_STALL) {
            usb_request_done(false);
        } else if (otg_out_ready(0)) {
            n = MIN(uh.want - uh.got, EP0_SIZE);
            otg_out_packet(0, uh.buf + uh.got, n);
            uh.got += n;
            if (uh.got >= uh.want) {
                uh.phase = UH_STATUS_IN;
            }
            next = USB_STEP_NS + n * USB_BYTE_NS;
        }
        break;
    case UH_STATUS_IN:
        if (otg.in[0].ctl & EP_STALL) {
            usb_request_done(false);
        } else if ((n = otg_in_ready(0)) >= 0) {
            otg_in_done(0, n);
            usb_request_done(true);
            next = USB_STEP_NS;
        }
        break;
    case UH_READY:
        if ((n = otg_in_ready(uh.bulk_in)) >= 0) {
            gs_frame_in(otg.in[uh.bulk_in].fifo, n);
            otg_in_done(uh.bulk_in, n);
            next = USB_STEP_NS + n * USB_BYTE_NS;
        }
        if (usb_in.n && uh.unechoed < GS_TX_MAX && otg_out_ready(uh.bulk_out)
            && (otg.out[uh.bulk_out].ctl & EP_USBAEP)) {
            M1dFrame f;
            uint8_t gs[GS_FRAME] = { 0 };
            fq_pop(&usb_in, &f);
            bool gs_usb = uh.product == USB_PRODUCT_GS;
            if (gs_usb != (f.wire == M1D_WIRE_USB)) {
                next = USB_STEP_NS;     /* it was for the device before */
                break;
            }
            if (!gs_usb) {
                /* what is written together goes in whole packets */
                uint8_t p[64];
                int len = 0;
                for (;;) {
                    memcpy(p + len, f.data, MIN(f.dlc, 8));
                    len += MIN(f.dlc, 8);
                    if (!usb_in.n || usb_in.f[usb_in.head].wire != M1D_WIRE_SERIAL
                        || len + usb_in.f[usb_in.head].dlc > (int)sizeof(p)) {
                        break;
                    }
                    fq_pop(&usb_in, &f);
                }
                otg_out_packet(uh.bulk_out, p, len);
                next = MAX(next, USB_STEP_NS + len * USB_BYTE_NS);
                break;
            }
            stl_le_p(gs, uh.unechoed);  /* echo_id: any but 0xffffffff */
            stl_le_p(gs + 4, f.id);
            gs[8] = f.dlc;
            memcpy(gs + 12, f.data, 8);
            otg_out_packet(uh.bulk_out, gs, GS_FRAME);
            uh.unechoed++;
            next = MAX(next, USB_STEP_NS + GS_FRAME * USB_BYTE_NS);
        }
        break;
    }
    if (next) {
        usb_kick(next);
    }
    otg_update();
}

static uint64_t otg_read(void *opaque, hwaddr off, unsigned size)
{
    if (off >= 0x1000) {
        if (!otg.rx_popped || !otg.rx_n) {
            return 0;
        }
        OtgRx *r = &otg.rx[otg.rx_head];
        uint32_t v = r->pos < r->words ? ldl_le_p(r->data + 4 * r->pos) : 0;
        if (++r->pos >= r->words) {
            otg_rx_drop();
            otg_update();
        }
        return v;
    }
    if (off >= 0x900 && off < 0x900 + 0x20 * OTG_EPS) {
        OtgIn *e = &otg.in[(off - 0x900) >> 5];
        switch (off & 0x1f) {
        case 0x00: return e->ctl;
        case 0x08: return e->intr;
        case 0x10: return e->tsiz;
        case 0x18: return (OTG_TXFIFO - e->len) / 4;
        }
        return 0;
    }
    if (off >= 0xb00 && off < 0xb00 + 0x20 * OTG_EPS) {
        OtgOut *e = &otg.out[(off - 0xb00) >> 5];
        switch (off & 0x1f) {
        case 0x00: return e->ctl;
        case 0x08: return e->intr;
        case 0x10: return e->tsiz;
        }
        return 0;
    }
    if (off >= 0x104 && off < 0x104 + 4 * (OTG_EPS - 1)) {
        return otg.txf[1 + ((off - 0x104) >> 2)];
    }
    switch (off) {
    case 0x000: return otg.gotgctl | (1u << 16) | (1u << 19);
    case 0x008: return otg.gahbcfg;
    case 0x00c: return otg.gusbcfg;
    case 0x010: return 1u << 31;        /* AHBIDL; the flushes are done at once */
    case 0x014: return otg_gintsts();
    case 0x018: return otg.gintmsk;
    case 0x01c: case 0x020:
        if (otg.rx_popped) {
            otg_rx_drop();
        }
        if (!otg.rx_n) {
            return 0;
        } else {
            uint32_t v = otg.rx[otg.rx_head].sts;
            if (off == 0x020) {
                otg.rx_popped = true;
                if (!otg.rx[otg.rx_head].words) {
                    if (((v >> 17) & 0xf) == PK_SETUP_DONE) {
                        otg.out[0].intr |= INT_STUP;
                        otg.out[0].ctl &= ~EP_EPENA;
                    }
                    otg_rx_drop();
                }
                otg_update();
                usb_kick(USB_STEP_NS);
            }
            return v;
        }
    case 0x024: return otg.grxfsiz;
    case 0x028: return otg.txf[0];
    case 0x038: return otg.gccfg;
    case 0x03c: return 0x00001200;
    case 0x800: return otg.dcfg;
    case 0x804: return otg.dctl;
    case 0x808: return otg.dsts;
    case 0x810: return otg.diepmsk;
    case 0x814: return otg.doepmsk;
    case 0x818: return otg_daint();
    case 0x81c: return otg.daintmsk;
    case 0xe00: return otg.pcgcctl;
    }
    return 0;
}

static uint32_t otg_ep_ctl(uint32_t old, uint32_t val, bool ep0)
{
    uint32_t c = (val & ~EP_WRITE_ONLY & ~EP_NAKSTS) | (old & EP_NAKSTS);
    if (val & EP_SNAK) {
        c |= EP_NAKSTS;
    }
    if (val & EP_CNAK) {
        c &= ~EP_NAKSTS;
    }
    if (c & EP_EPDIS) {
        c &= ~(EP_EPDIS | EP_EPENA);
    }
    if (ep0) {
        c |= EP_USBAEP;
    }
    return c;
}

static void otg_write(void *opaque, hwaddr off, uint64_t val, unsigned size)
{
    if (off >= 0x1000 && off < 0x1000 + 0x1000 * OTG_EPS) {
        OtgIn *e = &otg.in[(off - 0x1000) >> 12];
        if (e->len + 4 <= OTG_TXFIFO) {
            stl_le_p(e->fifo + e->len, val);
            e->len += 4;
        }
        usb_kick(USB_STEP_NS);
        return;
    }
    if (off >= 0x900 && off < 0x900 + 0x20 * OTG_EPS) {
        int ep = (off - 0x900) >> 5;
        OtgIn *e = &otg.in[ep];
        switch (off & 0x1f) {
        case 0x00: {
            bool was = e->ctl & EP_EPENA;
            e->ctl = otg_ep_ctl(e->ctl, val, !ep);
            if (was && (val & EP_EPDIS)) {
                e->intr |= INT_EPDISD;
            }
            usb_kick(USB_STEP_NS);
            break;
        }
        case 0x08: e->intr &= ~val; break;
        case 0x10: e->tsiz = val; break;
        }
        otg_update();
        return;
    }
    if (off >= 0xb00 && off < 0xb00 + 0x20 * OTG_EPS) {
        int ep = (off - 0xb00) >> 5;
        OtgOut *e = &otg.out[ep];
        switch (off & 0x1f) {
        case 0x00: e->ctl = otg_ep_ctl(e->ctl, val, !ep); usb_kick(USB_STEP_NS); break;
        case 0x08: e->intr &= ~val; break;
        case 0x10: e->tsiz = val; break;
        }
        otg_update();
        return;
    }
    if (off >= 0x104 && off < 0x104 + 4 * (OTG_EPS - 1)) {
        otg.txf[1 + ((off - 0x104) >> 2)] = val;
        return;
    }
    switch (off) {
    case 0x000: otg.gotgctl = val; break;
    case 0x008: otg.gahbcfg = val; break;
    case 0x00c: otg.gusbcfg = val; break;
    case 0x010:
        if (val & (1u << 5)) {          /* TXFFLSH */
            int f = (val >> 6) & 0x1f;
            for (int e = 0; e < OTG_EPS; e++) {
                if (f == 0x10 || f == e) {
                    otg.in[e].len = 0;
                }
            }
        }
        if (val & (1u << 4)) {          /* RXFFLSH */
            otg.rx_n = 0;
            otg.rx_popped = false;
        }
        break;
    case 0x014: otg.gintsts &= ~(val & ~GI_COMPUTED); break;
    case 0x018: otg.gintmsk = val; break;
    case 0x024: otg.grxfsiz = val; break;
    case 0x028: otg.txf[0] = val; break;
    case 0x038: otg.gccfg = val; usb_kick(USB_STEP_NS); break;
    case 0x800: otg.dcfg = val; break;
    case 0x804: otg.dctl = val; usb_kick(USB_STEP_NS); break;
    case 0x810: otg.diepmsk = val; break;
    case 0x814: otg.doepmsk = val; break;
    case 0x81c: otg.daintmsk = val; break;
    case 0xe00: otg.pcgcctl = val; break;
    }
    otg_update();
}

static const MemoryRegionOps otg_ops = {
    .read = otg_read,
    .write = otg_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .valid = { .min_access_size = 4, .max_access_size = 4 },
};

/****************************************************************
 * The independent watchdog: a reset when it isn't fed
 ****************************************************************/

static MemoryRegion iwdg_mr;
static QEMUTimer *iwdg_timer;
static uint32_t iwdg_pr, iwdg_rlr = 0xfff;
static bool iwdg_running;

static void iwdg_feed(void)
{
    if (iwdg_running) {
        uint64_t ticks = (uint64_t)(iwdg_rlr + 1) * (4u << MIN(iwdg_pr, 6u));
        timer_mod(iwdg_timer, now_ns() + muldiv64(ticks, NANOSECONDS_PER_SECOND,
                                                  board->f4 ? 32000 : 40000));
    }
}

static void iwdg_expired(void *opaque)
{
    qemu_log("kiln-m1d %s: the watchdog wasn't fed: reset\n", board->name);
    qemu_system_reset_request(SHUTDOWN_CAUSE_GUEST_RESET);
}

static uint64_t iwdg_read(void *opaque, hwaddr off, unsigned size)
{
    return off == 0x04 ? iwdg_pr : off == 0x08 ? iwdg_rlr : 0;
}

static void iwdg_write(void *opaque, hwaddr off, uint64_t val, unsigned size)
{
    if (off == 0x00) {
        if (val == 0xcccc) {
            iwdg_running = true;
        }
        if (val == 0xcccc || val == 0xaaaa) {
            iwdg_feed();
        }
    } else if (off == 0x04) {
        iwdg_pr = val & 7;
    } else if (off == 0x08) {
        iwdg_rlr = val & 0xfff;
    }
}

static const MemoryRegionOps iwdg_ops = {
    .read = iwdg_read,
    .write = iwdg_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .valid = { .min_access_size = 2, .max_access_size = 4 },
};

/****************************************************************
 * Heaters: a heater in a block (c_block) that loses heat to the air
 * (loss) and warms the thermistor (c_sensor) through g, as the other
 * machines'. The figures are the FLSun T1's hotend and a guess at the
 * bed's (a 360 x 300 plate on 800 W), not measured on an M1D. The
 * thermistors follow Klipper's three-point tables of the stock
 * configuration, so the temperatures klippy shows are the model's.
 ****************************************************************/

#define MAX_HEATERS 6
typedef struct {
    double block, temp;
    double c[3];                /* Steinhart-Hart */
} HeaterState;
static HeaterState heater[MAX_HEATERS];
static int64_t heaters_at;
static double ambient = 25.0;

static void ntc_fit(HeaterState *h, const NtcDef *n)
{
    double it[3], l[3], l3[3];
    for (int i = 0; i < 3; i++) {
        it[i] = 1.0 / (n->t[i] + 273.15);
        l[i] = log(n->r[i]);
        l3[i] = l[i] * l[i] * l[i];
    }
    double it12 = it[0] - it[1], it13 = it[0] - it[2];
    double l12 = l[0] - l[1], l13 = l[0] - l[2];
    double l312 = l3[0] - l3[1], l313 = l3[0] - l3[2];
    h->c[2] = (it12 - it13 * l12 / l13) / (l312 - l313 * l12 / l13);
    if (h->c[2] <= 0) {         /* no such curve: Klipper takes a beta */
        h->c[2] = 0;
        h->c[1] = it13 / l13;
        h->c[0] = it[0] - h->c[1] * l[0];
        return;
    }
    h->c[1] = (it12 - h->c[2] * l312) / l12;
    h->c[0] = it[0] - h->c[1] * l[0] - h->c[2] * l3[0];
}

static uint32_t ntc_adc(const HeaterState *h, const NtcDef *n)
{
    /* the resistance at this temperature, by bisection on ln R (near the
     * table: further out the bed's curve turns back) */
    double want = 1.0 / (h->temp + 273.15);
    double lo = log(n->r[2]) - 1.5, hi = log(n->r[0]) + 1.0;
    for (int i = 0; i < 40; i++) {
        double x = (lo + hi) / 2;
        if (h->c[0] + h->c[1] * x + h->c[2] * x * x * x < want) {
            lo = x;
        } else {
            hi = x;
        }
    }
    double r = exp(lo);
    return lround(r / (r + n->pullup) * 4095.0);
}

static void heaters_advance(void)
{
    int64_t now = now_ns();
    double dt = (now - heaters_at) * 1e-9;
    if (dt <= 0) {
        return;
    }
    heaters_at = now;
    int n = MAX(1, (int)ceil(dt / 0.05));
    double h1 = dt / n;
    for (int k = 0; k < board->nheaters; k++) {
        const HeaterDef *d = &board->heaters[k];
        HeaterState *h = &heater[k];
        if (d->heater == NOPIN) {
            h->block = h->temp = d->block ? heater[0].block : ambient;
            continue;
        }
        double p = pin_driven(d->heater) && pin_high(d->heater) ? d->power : 0.0;
        for (int i = 0; i < n; i++) {
            double flow = d->g * (h->block - h->temp);
            h->block += h1 * (p - flow - d->loss * (h->block - ambient)) / d->c_block;
            h->temp += h1 * (flow - d->wall * (h->temp - ambient)) / d->c_sensor;
        }
    }
}

/* The chamber's air, for the host to pass to the other boards. It cools
 * with the board unplugged too. */
static QEMUTimer *air_timer;

static void air_publish(void *opaque)
{
    static float told = -1000;
    heaters_advance();
    float t = heater[0].temp;
    if (fabsf(t - told) >= 0.1f) {
        uint32_t v;
        memcpy(&v, &t, 4);
        kiln_event(EV_AIR, 0, 0, v);
        told = t;
    }
    timer_mod(air_timer, now_ns() + NANOSECONDS_PER_SECOND);
}

static uint32_t analog_now(uint8_t pin)
{
    for (int k = 0; k < board->nheaters; k++) {
        if (board->heaters[k].sensor == pin) {
            heaters_advance();
            return ntc_adc(&heater[k], board->heaters[k].ntc);
        }
    }
    return 4095;                /* open */
}

/****************************************************************
 * ADC: SR, CR2, SQR3 and DR sit in the same places on both chips. One
 * conversion at a time, software started (SWSTART: bit 22 on the F1, bit
 * 30 on the F4).
 ****************************************************************/

typedef struct {
    uint32_t reg[0x50 / 4];
    QEMUTimer *done;
} Adc;
static Adc adc1;
static MemoryRegion adc_mr;

static void adc_done(void *opaque)
{
    unsigned ch = adc1.reg[0x34 / 4] & 0x1f;
    uint32_t v = 0;
    if (ch < 8) {
        v = analog_now(P('A', ch));
    } else if (ch < 10) {
        v = analog_now(P('B', ch - 8));
    } else if (ch < 16) {
        v = analog_now(P('C', ch - 10));
    } else if (ch == 16) {      /* the chip at 35 C: V25 0.76 V, 2.5 mV/C or 1.43, -4.3 */
        double volts = board->f4 ? 0.76 + 0.0025 * 10 : 1.43 - 0.0043 * 10;
        v = lround(volts / 3.3 * 4095.0);
    }
    adc1.reg[0x4c / 4] = v;
    adc1.reg[0] |= 2;           /* EOC */
}

static uint64_t adc_read(void *opaque, hwaddr off, unsigned size)
{
    if (off >= sizeof(adc1.reg)) {
        return store_get(0x40012000 + off);
    }
    uint32_t v = adc1.reg[off / 4];
    if (off == 0x4c) {
        adc1.reg[0] &= ~2u;
    }
    return v;
}

static void adc_write(void *opaque, hwaddr off, uint64_t val, unsigned size)
{
    if (off >= sizeof(adc1.reg)) {
        store_set(0x40012000 + off, val);
        return;
    }
    if (off == 0x00) {
        adc1.reg[0] &= val;     /* the flags clear by writing 0 */
        return;
    }
    if (off == 0x08) {
        uint32_t start = board->f4 ? 1u << 30 : 1u << 22;
        if (!board->f4) {
            val &= ~0xcu;       /* CAL, RSTCAL: done at once */
        }
        if ((val & start) && (adc1.reg[2] & 1)) {
            adc1.reg[0] = (adc1.reg[0] & ~2u) | 0x10;
            timer_mod(adc1.done, now_ns() + (board->f4 ? 4571 : 12000));
        }
        val &= ~start;
    }
    adc1.reg[off / 4] = val;
}

static const MemoryRegionOps adc_ops = {
    .read = adc_read,
    .write = adc_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .valid = { .min_access_size = 4, .max_access_size = 4 },
};

/****************************************************************
 * Fans: the rotor follows the drive with half a second's lag; the
 * tachometer gives two pulses a turn
 ****************************************************************/

#define MAX_FANS 8
#define FAN_TAU 0.5
static struct {
    double rpm, turns;
} fan[MAX_FANS];
static int64_t fans_at;

static void fans_advance(void)
{
    int64_t now = now_ns();
    double dt = (now - fans_at) * 1e-9;
    if (dt <= 0 || !board->nfans) {
        return;
    }
    fans_at = now;
    double k = exp(-dt / FAN_TAU);
    for (int i = 0; i < board->nfans; i++) {
        const FanDef *d = &board->fans[i];
        double want = pin_driven(d->pwm) && pin_high(d->pwm) ? d->rpm : 0.0;
        /* the turns under an exponential approach to the target */
        fan[i].turns += (want * dt + (fan[i].rpm - want) * FAN_TAU * (1 - k)) / 60.0;
        fan[i].rpm = want + (fan[i].rpm - want) * k;
        if (fan[i].rpm < 100 && !want) {
            fan[i].rpm = 0;
        }
    }
}

static uint32_t fans_tach(int port)
{
    uint32_t v = 0;
    fans_advance();
    for (int i = 0; i < board->nfans; i++) {
        uint8_t t = board->fans[i].tach;
        if (PORT(t) == port && ((int64_t)(fan[i].turns * 4) & 1)) {
            v |= BIT_OF(t);
        }
    }
    return v;
}

/****************************************************************
 * The TMC2209s on their single-wire UARTs (Klipper bit-bangs them,
 * src/tmcuart.c), as kiln_u1.c's: the driver times the request's edges,
 * decodes it, takes a write or answers a read 8 bit times later by the
 * line's level at the time the MCU samples it.
 ****************************************************************/

#define TMC_ADDR 3
#define TMC_MAX_EDGES 128
typedef struct {
    uint32_t reg[128];
    int64_t edge_ns[TMC_MAX_EDGES];
    int nedges;
    int64_t bit_ns;
    int64_t reply_ns;           /* the reply's start bit (0: no reply) */
    uint8_t reply[8];
} Tmc2209;

typedef struct {
    Tmc2209 tmc;
    int64_t pos;                /* 1/256 microsteps, as Klipper counts up */
    double mm;                  /* mm of one of them */
    bool moved;
} Motor;
#define MAX_MOTORS 8
static Motor motor[MAX_MOTORS];

static uint8_t tmc_crc8(const uint8_t *data, int len)
{
    uint8_t crc = 0;
    for (int i = 0; i < len; i++) {
        uint8_t b = data[i];
        for (int k = 0; k < 8; k++) {
            crc = ((crc >> 7) ^ (b & 1)) ? (crc << 1) ^ 0x07 : crc << 1;
            b >>= 1;
        }
    }
    return crc;
}

static void tmc2209_reset(Tmc2209 *t)
{
    memset(t, 0, sizeof(*t));
    t->reg[0x6c] = 0x10000053;          /* CHOPCONF */
    t->reg[0x00] = 0x00000101;          /* GCONF */
}

static uint32_t tmc2209_read(Tmc2209 *t, unsigned addr)
{
    switch (addr) {
    case 0x06: return 0x21u << 24;      /* IOIN: VERSION */
    case 0x12: return 0xfffff;          /* TSTEP: standing still */
    case 0x6f: return (1u << 31) | ((t->reg[0x10] & 0x1f) << 16);   /* DRV_STATUS */
    }
    return t->reg[addr];
}

static int tmc_uart_frames(Tmc2209 *t, uint8_t *out, int max)
{
    int n = t->nedges;
    if (n < 5) {
        return 0;
    }
    int64_t b = (t->edge_ns[4] - t->edge_ns[0]) / 4;
    if (b <= 0) {
        return 0;
    }
    t->bit_ns = b;
    uint8_t bits[10 * 8];
    int nbits = 0;
    for (int i = 0; i + 1 < n && nbits < (int)sizeof(bits); i++) {
        int k = (int)((t->edge_ns[i + 1] - t->edge_ns[i] + b / 2) / b);
        for (int j = 0; j < k && nbits < (int)sizeof(bits); j++) {
            bits[nbits++] = i & 1;
        }
    }
    while (nbits < (int)sizeof(bits)) {
        bits[nbits++] = 1;
    }
    int frames = 0;
    for (int f = 0; f < max && f < 8; f++) {
        const uint8_t *fb = bits + 10 * f;
        if (fb[0] != 0 || fb[9] != 1) {
            break;
        }
        uint8_t v = 0;
        for (int k = 0; k < 8; k++) {
            v |= fb[1 + k] << k;
        }
        out[frames++] = v;
    }
    return frames;
}

static void tmc_uart_finish(Tmc2209 *t, const char *name)
{
    uint8_t m[8];
    int frames = tmc_uart_frames(t, m, 8);
    int64_t start = t->nedges ? t->edge_ns[0] : 0;
    t->nedges = 0;
    if (frames < 4 || (m[0] & 0x0f) != 0x05 || m[1] != TMC_ADDR) {
        qemu_log_mask(LOG_GUEST_ERROR, "kiln-m1d %s: tmc2209 %s: not a request (%d frames)\n",
                      board->name, name, frames);
        return;
    }
    bool write = m[2] & 0x80;
    unsigned addr = m[2] & 0x7f;
    int len = write ? 8 : 4;
    if (frames < len || tmc_crc8(m, len - 1) != m[len - 1]) {
        qemu_log_mask(LOG_GUEST_ERROR, "kiln-m1d %s: tmc2209 %s: bad request\n",
                      board->name, name);
        return;
    }
    if (write) {
        if (addr == 0x01) {
            t->reg[addr] = 0;           /* GSTAT: write 1 to clear */
        } else if (addr != 0x06 && addr != 0x02 && addr != 0x6a) {
            t->reg[addr] = ldl_be_p(m + 3);
        }
        t->reg[0x02] = (t->reg[0x02] + 1) & 0xff;       /* IFCNT */
        return;
    }
    t->reply[0] = 0x05;
    t->reply[1] = 0xff;
    t->reply[2] = addr;
    stl_be_p(t->reply + 3, tmc2209_read(t, addr));
    t->reply[7] = tmc_crc8(t->reply, 7);
    t->reply_ns = start + (len * 10 + 8) * t->bit_ns + t->bit_ns / 2;
}

static void tmc_uart_edges(int port, uint32_t changed)
{
    for (int i = 0; i < board->nmotors; i++) {
        const MotorDef *d = &board->motors[i];
        Tmc2209 *t = &motor[i].tmc;
        if (PORT(d->uart) != port || !(changed & BIT_OF(d->uart))) {
            continue;
        }
        int64_t now = now_ns();
        if (t->nedges && t->bit_ns && now - t->edge_ns[t->nedges - 1] > 12 * t->bit_ns) {
            tmc_uart_finish(t, d->name);        /* a write, done long ago */
        }
        if (t->nedges == 0) {
            t->reply_ns = 0;
            if (pin_high(d->uart)) {
                continue;                       /* not a start bit */
            }
        }
        if (t->nedges < TMC_MAX_EDGES) {
            t->edge_ns[t->nedges++] = now;
        }
        if (t->nedges == 5) {
            t->bit_ns = (t->edge_ns[4] - t->edge_ns[0]) / 4;
        }
    }
}

/* The UART lines the MCU listens to */
static uint32_t tmc_uart_levels(int port, uint32_t pins)
{
    uint32_t v = pins;
    for (int i = 0; i < board->nmotors; i++) {
        const MotorDef *d = &board->motors[i];
        Tmc2209 *t = &motor[i].tmc;
        if (PORT(d->uart) != port || !(pins & BIT_OF(d->uart))) {
            continue;
        }
        if (t->nedges) {
            tmc_uart_finish(t, d->name);        /* the request is done */
        }
        if (t->reply_ns) {
            int64_t now = now_ns();
            int64_t k = now >= t->reply_ns ? (now - t->reply_ns) / t->bit_ns : -1;
            if (k >= 80) {
                t->reply_ns = 0;
            } else if (k >= 0) {
                int f = k / 10, bit = k % 10;
                if (bit == 0 || (bit < 9 && !((t->reply[f] >> (bit - 1)) & 1))) {
                    v &= ~BIT_OF(d->uart);
                }
            }
        }
    }
    return v;
}

/****************************************************************
 * Motion: a step edge (rising; both with DEDGE) with the driver enabled
 * and chopping moves its motor one microstep of the driver's MRES. At a
 * hard stop the step is lost, as a stalled motor's. The positions go to
 * the host twice a millisecond while they change.
 ****************************************************************/

#define POSITION_PERIOD_NS 500000
static QEMUTimer *position_timer;

static double motor_position(int i)
{
    return motor[i].pos * motor[i].mm;
}

static void positions_publish(void *opaque)
{
    for (int i = 0; i < board->nmotors; i++) {
        if (motor[i].moved) {
            float f = motor_position(i);
            uint32_t v;
            motor[i].moved = false;
            memcpy(&v, &f, 4);
            kiln_event(EV_POSITION, 0, i, v);
        }
    }
}

static void motor_steps(int port, uint32_t changed)
{
    for (int i = 0; i < board->nmotors; i++) {
        const MotorDef *d = &board->motors[i];
        if (PORT(d->step) != port || !(changed & BIT_OF(d->step))) {
            continue;
        }
        Motor *m = &motor[i];
        uint32_t chop = m->tmc.reg[0x6c];
        if (!pin_high(d->step) && !(chop & (1u << 29))) {
            continue;
        }
        if (!pin_driven(d->enable) || pin_high(d->enable) || !(chop & 0xf)) {
            continue;
        }
        int64_t step = 1 << MIN((chop >> 24) & 0xf, 8u);
        int64_t to = m->pos + (pin_high(d->dir) == d->fwd ? step : -step);
        if (to * m->mm > d->max || to * m->mm < d->min) {
            continue;
        }
        m->pos = to;
        m->moved = true;
        if (!timer_pending(position_timer)) {
            timer_mod(position_timer, now_ns() + POSITION_PERIOD_NS);
        }
    }
}

/****************************************************************
 * I2C2 (the STM32F1's, polled) and the LDC1612 on it. A byte takes nine
 * bits at 100 kHz. The coil's frequency comes from the host, which knows
 * how far the bed is; the chip converts it at its own rate.
 ****************************************************************/

#define LDC_ADDR        0x2a
#define LDC_FREF        12000000.0
#define LDC_NOISE_HZ    20.0    /* a conversion's noise (sigma): a guess */
#define I2C_BIT_NS      10000
#define I2C_BYTE_NS     (9 * I2C_BIT_NS)

static struct {
    uint16_t reg[256];
    uint8_t ptr;
    int nwritten;
    uint8_t msb;
    int64_t next;               /* the running conversion's end (0: asleep) */
    bool ready;
    uint32_t data;
    double hz;
    uint32_t seed;
} ldc = { .hz = 3000000.0, .seed = 1 };

/* About a normal deviate, the same series each run. Never two equal
 * samples, as from the chip: Sovol's touch probing (sensor_ldc1612.c
 * check_home) skips a sample equal to the last, so it would never see a
 * noiseless coil stop. */
static double ldc_noise(void)
{
    double sum = 0;
    for (int i = 0; i < 12; i++) {
        ldc.seed = ldc.seed * 1664525 + 1013904223;
        sum += (ldc.seed >> 8) / 16777216.0;
    }
    return sum - 6.0;
}

static void ldc_reset(void)
{
    memset(ldc.reg, 0, sizeof(ldc.reg));
    ldc.reg[0x1a] = 0x2801;     /* CONFIG: asleep */
    ldc.reg[0x7e] = 0x5449;
    ldc.reg[0x7f] = 0x3055;
    ldc.next = 0;
    ldc.ready = false;
}

static void ldc_run(void)
{
    if (ldc.reg[0x1a] & (1u << 13)) {
        ldc.next = 0;
        return;
    }
    int64_t now = now_ns();
    int64_t period = (int64_t)(MAX(ldc.reg[0x08], 5) * 16 / LDC_FREF * 1e9);
    if (!ldc.next) {
        ldc.next = now + (int64_t)(ldc.reg[0x10] * 16 / LDC_FREF * 1e9) + period;
    }
    if (now >= ldc.next) {
        ldc.next += ((now - ldc.next) / period + 1) * period;
        ldc.data = (uint32_t)lround((ldc.hz + LDC_NOISE_HZ * ldc_noise())
                                    / LDC_FREF * (1 << 28)) & 0x0fffffff;
        ldc.ready = true;
    }
}

static uint8_t ldc_read_byte(int n)
{
    uint16_t v = ldc.reg[ldc.ptr];
    ldc_run();
    if (ldc.ptr == 0x00) {
        ldc.reg[0x01] = ldc.data;       /* the low half latches with the high one */
        v = ldc.data >> 16;
        ldc.ready = false;
    } else if (ldc.ptr == 0x18) {
        v = ldc.ready ? 0x0048 : 0;     /* DRDY, UNREADCONV0 */
    } else if (ldc.ptr == 0x1e) {
        v = (v & 0xf800) | (15 << 6);   /* the drive current it found itself */
    }
    return n & 1 ? v & 0xff : v >> 8;
}

static void ldc_write_byte(uint8_t b)
{
    int n = ldc.nwritten++;
    if (n == 0) {
        ldc.ptr = b;
    } else if (n & 1) {
        ldc.msb = b;
    } else if (ldc.ptr < 0x7e) {
        ldc.reg[ldc.ptr] = ldc.msb << 8 | b;
    }
}

#define I2C_START       (1u << 8)
#define I2C_STOP        (1u << 9)
#define I2C_SWRST       (1u << 15)
#define SR1_SB          (1u << 0)
#define SR1_ADDR        (1u << 1)
#define SR1_BTF         (1u << 2)
#define SR1_RXNE        (1u << 6)
#define SR1_TXE         (1u << 7)
#define SR1_AF          (1u << 10)

enum { I2_IDLE, I2_START, I2_SB, I2_ADDRESS, I2_ADDRESSED, I2_TX, I2_RX, I2_NACK };
static struct {
    MemoryRegion mr;
    uint32_t cr1, reg[10];
    int state;
    int64_t at;                 /* when the wire's current business is done */
    bool reading, stop;
    int nread;
    uint8_t dr, shift;
    bool dr_full, shift_full, coming;
} i2c;

static void i2c_rx_begin(int64_t t)
{
    if (!i2c.stop && !i2c.shift_full) {
        i2c.coming = true;
        i2c.at = t + I2C_BYTE_NS;
    }
}

static void i2c_run(void)
{
    int64_t now = now_ns();
    if (now < i2c.at) {
        return;
    }
    switch (i2c.state) {
    case I2_START:
        i2c.state = I2_SB;
        break;
    case I2_ADDRESS:
        i2c.state = (i2c.dr >> 1) == LDC_ADDR ? I2_ADDRESSED : I2_NACK;
        break;
    case I2_RX:
        if (i2c.coming) {
            uint8_t b = ldc_read_byte(i2c.nread++);
            i2c.coming = false;
            if (!i2c.dr_full) {
                i2c.dr = b;
                i2c.dr_full = true;
                i2c_rx_begin(i2c.at);
            } else {
                i2c.shift = b;  /* the clock stays low till DR is read */
                i2c.shift_full = true;
            }
        }
        break;
    }
}

static uint64_t i2c_read(void *opaque, hwaddr off, unsigned size)
{
    uint32_t v = 0;
    i2c_run();
    switch (off) {
    case 0x00:
        return i2c.cr1;
    case 0x10:
        v = i2c.dr;
        if (i2c.state == I2_RX && i2c.dr_full) {
            i2c.dr_full = false;
            if (i2c.shift_full) {
                i2c.dr = i2c.shift;
                i2c.dr_full = true;
                i2c.shift_full = false;
                i2c_rx_begin(now_ns());
            }
        }
        return v;
    case 0x14:
        switch (i2c.state) {
        case I2_SB: return SR1_SB;
        case I2_ADDRESSED: return SR1_ADDR | (i2c.reading ? 0 : SR1_TXE);
        case I2_TX: return now_ns() >= i2c.at ? SR1_TXE | SR1_BTF : 0;
        case I2_RX: return (i2c.dr_full ? SR1_RXNE : 0) | (i2c.shift_full ? SR1_BTF : 0);
        case I2_NACK: return SR1_AF;
        }
        return 0;
    case 0x18:
        v = i2c.state == I2_IDLE || i2c.stop ? 0 : 3;   /* MSL, BUSY */
        if (i2c.state == I2_ADDRESSED) {
            v = 3 | (i2c.reading ? 0 : 4);
            if (i2c.reading) {
                i2c.state = I2_RX;
                i2c.nread = 0;
                i2c.dr_full = i2c.shift_full = false;
                i2c_rx_begin(now_ns());
            } else {
                i2c.state = I2_TX;
                ldc.nwritten = 0;
                i2c.at = 0;
            }
        }
        return v;
    }
    return off < 0x28 ? i2c.reg[off / 4] : 0;
}

static void i2c_write(void *opaque, hwaddr off, uint64_t val, unsigned size)
{
    i2c_run();
    switch (off) {
    case 0x00:
        if (val & I2C_SWRST) {
            i2c.state = I2_IDLE;
            i2c.stop = false;
            i2c.cr1 = val;
            return;
        }
        if (val & I2C_START) {
            i2c.state = I2_START;
            i2c.stop = false;
            i2c.at = MAX(now_ns(), i2c.at) + I2C_BIT_NS;
        } else if (val & I2C_STOP) {
            i2c.stop = true;
            if (i2c.state != I2_RX) {
                i2c.state = I2_IDLE;
            }
        }
        i2c.cr1 = val & ~(I2C_START | I2C_STOP);
        return;
    case 0x10:
        if (i2c.state == I2_SB) {
            i2c.dr = val;
            i2c.reading = val & 1;
            i2c.state = I2_ADDRESS;
            i2c.at = now_ns() + I2C_BYTE_NS;
        } else if (i2c.state == I2_TX) {
            ldc_write_byte(val);
            i2c.at = MAX(now_ns(), i2c.at) + I2C_BYTE_NS;
        }
        return;
    case 0x14:
        if (i2c.state == I2_NACK && !(val & SR1_AF)) {
            i2c.state = I2_IDLE;
        }
        return;
    }
    if (off < 0x28) {
        i2c.reg[off / 4] = val;
    }
}

static const MemoryRegionOps i2c_ops = {
    .read = i2c_read,
    .write = i2c_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .valid = { .min_access_size = 2, .max_access_size = 4 },
};

/****************************************************************
 * The LIS2DW on bit-banged SPI (mode 3): its registers and a FIFO that is
 * always full of the same sample, 1 g downwards
 ****************************************************************/

static struct {
    uint8_t reg[64];
    uint8_t in, out, addr;
    int nbits;
    bool read, miso;
} acc;

static uint8_t acc_reg(uint8_t a)
{
    switch (a) {
    case 0x0f: return 0x44;             /* WHO_AM_I */
    case 0x2f: return 0x80 | 32;        /* FIFO_SAMPLES: over the threshold, full */
    case 0x2c: return 0x00;             /* OUT_Z: 1 g at 16 g full scale */
    case 0x2d: return 0x08;
    }
    return a >= 0x28 && a < 0x2e ? 0 : acc.reg[a & 63];
}

static void acc_edges(uint32_t changed)
{
    if (changed & BIT_OF(board->acc_cs)) {
        acc.nbits = 0;
        acc.miso = false;
    }
    if (pin_high(board->acc_cs) || !(changed & BIT_OF(board->acc_clk))) {
        return;
    }
    if (!pin_high(board->acc_clk)) {
        /* falling: the chip's next bit out */
        int bit = acc.nbits % 8;
        if (bit == 0 && acc.nbits >= 8) {
            acc.out = acc.read ? acc_reg(acc.addr) : 0;
            /* a burst runs round the six output registers */
            acc.addr = acc.addr == 0x2d ? 0x28 : (acc.addr + 1) & 63;
        }
        acc.miso = acc.nbits >= 8 && (acc.out >> (7 - bit)) & 1;
        return;
    }
    acc.in = acc.in << 1 | pin_high(board->acc_mosi);
    if (++acc.nbits % 8 == 0) {
        if (acc.nbits == 8) {
            acc.read = acc.in & 0x80;
            acc.addr = acc.in & 63;
        } else if (!acc.read) {
            acc.reg[(acc.addr - 1) & 63] = acc.in;
        }
    }
}

static uint32_t acc_level(int port)
{
    return acc.miso ? BIT_OF(board->acc_miso) : 0;
}

/****************************************************************
 * The host's values
 ****************************************************************/

static void motor_place(int i, double mm)
{
    motor[i].pos = llround(mm / motor[i].mm);
    motor[i].moved = true;
    timer_mod(position_timer, now_ns());
}

static void host_value(int unit, int index, uint32_t value)
{
    float f;
    memcpy(&f, &value, 4);
    if (unit == IV_MOTOR && index < board->nmotors) {
        motor_place(index, f);
    } else if (unit == IV_EDDY) {
        ldc_run();
        ldc.hz = f;
    } else if (unit == IV_AMBIENT) {
        heaters_advance();
        ambient = f;
    }
}

/****************************************************************
 * Reset and the machines
 ****************************************************************/

static void m1d_reset(void *opaque)
{
    heaters_advance();
    fans_advance();
    g_hash_table_remove_all(regs);
    store_set(rcc_base(), 0x83);        /* the internal oscillator runs */
    flash_reset();
    gpio_reset();
    for (int i = 0; i < board->nmotors; i++) {
        tmc2209_reset(&motor[i].tmc);
        motor[i].moved = true;          /* tell the host where they stand */
    }
    if (board->nmotors) {
        timer_mod(position_timer, now_ns());
    }
    memset(adc1.reg, 0, sizeof(adc1.reg));
    timer_del(adc1.done);
    can_reset();
    if (board->usb) {
        otg_reset();
    }
    i2c.state = I2_IDLE;
    i2c.stop = false;
    i2c.at = 0;
    timer_del(iwdg_timer);
    iwdg_running = false;
    iwdg_pr = 0;
    iwdg_rlr = 0xfff;
    dwt_ctrl = 0;
    dwt_base_ns = now_ns();
    kiln_event(EV_RESET, 0, 0, 0);
}

static void io_region(MemoryRegion *mr, const MemoryRegionOps *ops, void *opaque,
                      const char *name, hwaddr base, uint64_t size)
{
    memory_region_init_io(mr, NULL, ops, opaque, name, size);
    memory_region_add_subregion_overlap(get_system_memory(), base, mr, 1);
}

static void m1d_init(MachineState *machine, const M1dBoard *b)
{
    board = b;
    MemoryRegion *sys = get_system_memory();
    Clock *cpuclk = clock_new(OBJECT(machine), "CPUCLK");
    Clock *refclk = clock_new(OBJECT(machine), "REFCLK");
    clock_set_hz(cpuclk, b->hz);
    clock_set_hz(refclk, b->hz / 8);

    memory_region_init_rom_device(&flash, NULL, &flash_data_ops, NULL, "m1d.flash",
                                  b->flash, &error_fatal);
    fl.mem = memory_region_get_ram_ptr(&flash);
    memset(fl.mem, 0xff, b->flash);
    bool loader = flash_open();
    memory_region_add_subregion(sys, FLASH_BASE, &flash);
    memory_region_init_alias(&flash_alias, NULL, "m1d.flash.alias", &flash, 0, b->flash);
    memory_region_add_subregion(sys, 0, &flash_alias);
    memory_region_init_ram(&sram, NULL, "m1d.sram", b->sram, &error_fatal);
    memory_region_add_subregion(sys, SRAM_BASE, &sram);

    /* system memory: the flash size and the unique ID where each chip has
     * them, and at its start the unpowered board's idle loop
     * (kiln_power_register: "cpsie i; wfi; cpsid i; b") */
    hwaddr sm_base = b->f4 ? 0x1fff0000 : 0x1ffff000;
    uint32_t sm_size = b->f4 ? 0x8000 : 0x800;
    memory_region_init_rom(&sysmem, NULL, "m1d.sysmem", sm_size, &error_fatal);
    memory_region_add_subregion(sys, sm_base, &sysmem);
    uint8_t *sm = memory_region_get_ram_ptr(&sysmem);
    memset(sm, 0xff, sm_size);
    stl_le_p(sm, 0xbf30b662);
    stl_le_p(sm + 4, 0xe7fbb672);
    stw_le_p(sm + (b->f4 ? 0x7a22 : 0x7e0), b->flash / KiB);
    char uid[13];
    snprintf(uid, sizeof(uid), "KilnM1D%-5s", b->name);
    memcpy(sm + (b->f4 ? 0x7a10 : 0x7e8), uid, 12);

    regs = g_hash_table_new(g_direct_hash, g_direct_equal);
    touched = g_hash_table_new(g_direct_hash, g_direct_equal);
    memory_region_init_io(&periph_mr, NULL, &periph_ops, NULL, "m1d.periph", PERIPH_SIZE);
    memory_region_add_subregion_overlap(sys, PERIPH_BASE, &periph_mr, -1);
    io_region(&rcc_mr, &rcc_ops, NULL, "m1d.rcc", rcc_base(), 0x400);
    io_region(&fl.mr, &flash_reg_ops, NULL, "m1d.flash-if", b->f4 ? 0x40023c00 : 0x40022000, 0x400);
    for (int p = 0; p < (b->f4 ? NPORTS : 7); p++) {
        io_region(&gpio[p].mr, &gpio_ops, (void *)(uintptr_t)p, "m1d.gpio",
                  (b->f4 ? 0x40020000 : 0x40010800) + 0x400 * p, 0x400);
    }
    can.tx_timer = timer_new_ns(QEMU_CLOCK_VIRTUAL, can_tx_done, NULL);
    can.rx_timer = timer_new_ns(QEMU_CLOCK_VIRTUAL, can_rx_step, NULL);
    io_region(&can.mr, &can_ops, NULL, "m1d.can1", CAN1_BASE, 0x400);
    adc1.done = timer_new_ns(QEMU_CLOCK_VIRTUAL, adc_done, NULL);
    io_region(&adc_mr, &adc_ops, NULL, "m1d.adc", b->f4 ? 0x40012000 : 0x40012400, 0x400);
    iwdg_timer = timer_new_ns(QEMU_CLOCK_VIRTUAL, iwdg_expired, NULL);
    io_region(&iwdg_mr, &iwdg_ops, NULL, "m1d.iwdg", IWDG_BASE, 0x400);
    if (b->eddy) {
        ldc_reset();
        memory_region_init_io(&i2c.mr, NULL, &i2c_ops, NULL, "m1d.i2c2", 0x400);
        memory_region_enable_lockless_io(&i2c.mr);  /* (busy-polled) */
        memory_region_add_subregion_overlap(sys, I2C2_BASE, &i2c.mr, 1);
    }

    /* the pins the models follow */
    position_timer = timer_new_ns(QEMU_CLOCK_VIRTUAL, positions_publish, NULL);
    for (int i = 0; i < b->nmotors; i++) {
        const MotorDef *d = &b->motors[i];
        motor[i].mm = d->rotation / (200.0 * 256.0);
        motor[i].pos = llround(d->start / motor[i].mm);
        gpio[PORT(d->step)].steps |= BIT_OF(d->step);
        gpio[PORT(d->uart)].uarts |= BIT_OF(d->uart);
        gpio[PORT(d->step)].quiet |= BIT_OF(d->step);
        gpio[PORT(d->dir)].quiet |= BIT_OF(d->dir);
        gpio[PORT(d->uart)].quiet |= BIT_OF(d->uart);
    }
    for (int i = 0; i < b->nheaters; i++) {
        const HeaterDef *d = &b->heaters[i];
        heater[i].block = heater[i].temp = ambient;
        ntc_fit(&heater[i], d->ntc);
        if (d->heater != NOPIN) {
            gpio[PORT(d->heater)].watched |= BIT_OF(d->heater);
            gpio[PORT(d->heater)].quiet |= BIT_OF(d->heater);
        }
    }
    if (b->air) {
        air_timer = timer_new_ns(QEMU_CLOCK_VIRTUAL, air_publish, NULL);
        timer_mod(air_timer, NANOSECONDS_PER_SECOND);
    }
    for (int i = 0; i < b->nfans; i++) {
        const FanDef *d = &b->fans[i];
        gpio[PORT(d->pwm)].watched |= BIT_OF(d->pwm);
        gpio[PORT(d->pwm)].quiet |= BIT_OF(d->pwm);
        gpio[PORT(d->tach)].tachs |= BIT_OF(d->tach);
    }
    if (b->acc_cs != NOPIN) {
        gpio[PORT(b->acc_cs)].quiet |= BIT_OF(b->acc_cs) | BIT_OF(b->acc_clk)
            | BIT_OF(b->acc_mosi);
    }

    g_autofree char *cpu = g_strdup_printf("%s-arm-cpu", b->cpu);
    object_initialize_child(OBJECT(machine), "armv7m", &armv7m, TYPE_ARMV7M);
    DeviceState *dev = DEVICE(&armv7m);
    qdev_prop_set_uint32(dev, "num-irq", NUM_IRQ);
    qdev_prop_set_uint8(dev, "num-prio-bits", 4);
    qdev_prop_set_string(dev, "cpu-type", cpu);
    icount_relaxed_io = !getenv("KILN_EXACT_IO");
    uint32_t app = loader ? 0 : b->f4 ? APP_F4 : APP_F1;
    qdev_prop_set_uint32(dev, "init-svtor", FLASH_BASE + app);
    qdev_prop_set_uint32(dev, "init-nsvtor", FLASH_BASE + app);
    qdev_connect_clock_in(dev, "cpuclk", cpuclk);
    qdev_connect_clock_in(dev, "refclk", refclk);
    object_property_set_link(OBJECT(&armv7m), "memory", OBJECT(sys), &error_abort);
    sysbus_realize(SYS_BUS_DEVICE(&armv7m), &error_fatal);
    memory_region_init_io(&dwt_mr, NULL, &dwt_ops, NULL, "m1d.dwt", 0x1000);
    memory_region_enable_lockless_io(&dwt_mr);
    memory_region_add_subregion_overlap(&armv7m.container, DWT_BASE, &dwt_mr, 0);

    can.irq_tx = qdev_get_gpio_in(dev, CAN_IRQ_TX);
    can.irq_rx0 = qdev_get_gpio_in(dev, CAN_IRQ_RX0);
    if (b->usb) {
        otg.timer = timer_new_ns(QEMU_CLOCK_VIRTUAL, usb_host_step, NULL);
        otg.irq = qdev_get_gpio_in(dev, OTG_IRQ);
        io_region(&otg.mr, &otg_ops, NULL, "m1d.otgfs", OTG_BASE, OTG_SIZE);
    }

    static const KilnHostHooks hooks = { .level = host_level, .value = host_value };
    kiln_common_init(&hooks);
    if (!KB) {
        error_report("kiln-m1d: runs in lockstep only: set KILN_BRIDGE"
                     " (py/native/kiln_native.py)");
        exit(1);
    }
    kiln_serial_attach(frames_poll, frames_receive, 100000);
    qemu_register_reset(m1d_reset, NULL);

    armv7m_load_kernel(armv7m.cpu, loader ? NULL : machine->kernel_filename, FLASH_BASE + app,
                       b->flash - app);
    kiln_power_register(sm_base);
}

#define M1D_MACHINE(id, name, core)                                             \
static void m1d_##id##_init(MachineState *machine)                              \
{                                                                               \
    m1d_init(machine, &board_##id);                                             \
}                                                                               \
static void m1d_##id##_machine_init(MachineClass *mc)                           \
{                                                                               \
    static const char * const cpus[] = { ARM_CPU_TYPE_NAME(core), NULL };       \
    mc->desc = board_##id.desc;                                                 \
    mc->init = m1d_##id##_init;                                                 \
    mc->valid_cpu_types = cpus;                                                 \
    mc->default_ram_size = 0;                                                   \
}                                                                               \
DEFINE_MACHINE_ARM(name, m1d_##id##_machine_init)

M1D_MACHINE(mcu, "kiln-m1d-mcu", "cortex-m4")
M1D_MACHINE(main, "kiln-m1d-main", "cortex-m4")
M1D_MACHINE(t0, "kiln-m1d-t0", "cortex-m3")
M1D_MACHINE(flex, "kiln-m1d-flex", "cortex-m3")
M1D_MACHINE(nozzle, "kiln-m1d-nozzle", "cortex-m3")
M1D_MACHINE(feed, "kiln-m1d-feed", "cortex-m3")
M1D_MACHINE(chamber, "kiln-m1d-chamber", "cortex-m3")
