/*
 * Kiln simulator: the Snapmaker U1's boards.
 *
 * kiln-u1-main: the main board's AT32F403A (Cortex-M4F, 240 MHz, 1 MiB
 * flash, 96 KiB SRAM), Klipper at 0x08000000 (no boot loader), its host
 * link UART5 (PB8/PB9, 921600; /dev/ttyS6 on the printer).
 * kiln-u1-head: a toolhead's AT32F415 (Cortex-M4, 144 MHz, 128 KiB flash,
 * 32 KiB SRAM). Snapmaker's power-loss record sits in the last two
 * flash sectors (0x080ff000 / 0x0801f800): flash reads there must work.
 * The real toolheads talk USB CDC; the simulator builds their firmware
 * (Snapmaker's u1-klipper, lava/at32f415_config) with USART3 (PB10/PB11,
 * 921600) in its place, until the OTG FS device is modeled.
 *
 * Both chips keep the STM32F1 register layout Klipper's stm32 port uses
 * (Snapmaker builds them as MACH_AT32F403A / MACH_AT32F415): the CRM's
 * ready bits sit where the RCC's do, the GPIO, USART and watchdog are
 * F1-style. Modeled so far: flash, SRAM, system memory (flash size, unique
 * ID), the CRM's ready bits, the DWT cycle counter (Klipper's clock), GPIO
 * A-G, ADC1/ADC2, SPI with the X/Y TMC2240s, the TMC2209s on UART (Z, the
 * extruders), the host link USART, a bxCAN stub and the watchdog; other peripherals are a
 * sparse register store whose first use is logged (-d unimp).
 *
 * The world (heaters, motion, the drivers, the docks) comes next
 * (docs/u1-plan.md).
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
#include "chardev/char-fe.h"
#include "kiln_common.h"

#define FLASH_BASE      0x08000000
#define SRAM_BASE       0x20000000
#define SYSMEM_BASE     0x1ffff000
#define SYSMEM_SIZE     0x800
#define PERIPH_BASE     0x40000000
#define PERIPH_SIZE     0x20000000
#define RCC_BASE        0x40021000
#define GPIO_BASE       0x40010800   /* A; B-G every 0x400 */
#define NPORTS          7
#define IWDG_BASE       0x40003000
#define DWT_BASE        0xe0001000
#define NUM_IRQ         96

typedef struct {
    const char *desc;
    const char *cpu;      /* QEMU's core: cortex-m4 */
    uint64_t hz;          /* the core's clock */
    uint32_t flash;       /* bytes */
    uint32_t sram;        /* bytes */
    hwaddr usart;         /* the host link's USART */
    int usart_irq;
    uint8_t uid;          /* the unique ID's last byte: tells the boards apart */
} U1Board;

static const U1Board board_main = {
    .desc = "Kiln simulator: Snapmaker U1 main board (AT32F403A)",
    .cpu = "cortex-m4", .hz = 240000000ULL, .flash = 1 * MiB, .sram = 96 * KiB,
    .usart = 0x40005000, .usart_irq = 53, .uid = 'M',
};
static const U1Board board_head = {
    .desc = "Kiln simulator: Snapmaker U1 toolhead (AT32F415, serial build)",
    .cpu = "cortex-m4", .hz = 144000000ULL, .flash = 128 * KiB, .sram = 32 * KiB,
    .usart = 0x40004800, .usart_irq = 39, .uid = 'H',
};

static const U1Board *board;
static uint64_t cpu_hz;
static ARMv7MState armv7m;
static MemoryRegion flash, flash_alias, sram, sysmem;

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
        qemu_log_mask(LOG_UNIMP, "kiln-u1: first %s in peripheral block 0x%08"
                      HWADDR_PRIx " (at 0x%08" HWADDR_PRIx ")\n",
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
 * RCC: the ready bits the clock setup waits for
 ****************************************************************/

static MemoryRegion rcc_mr;

static uint64_t rcc_read(void *opaque, hwaddr off, unsigned size)
{
    uint32_t v = store_get(RCC_BASE + off);
    if (off == 0x00) { /* CR: HSIRDY, HSERDY, PLLRDY follow their ON bits */
        v |= (v & 1) << 1;
        v |= (v & (1u << 16)) << 1;
        v |= (v & (1u << 24)) << 1;
    } else if (off == 0x04) { /* CFGR: SWS follows SW */
        v = (v & ~0xcu) | ((v & 3) << 2);
    }
    return v;
}

static void rcc_write(void *opaque, hwaddr off, uint64_t val, unsigned size)
{
    store_set(RCC_BASE + off, val);
}

static const MemoryRegionOps rcc_ops = {
    .read = rcc_read,
    .write = rcc_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .valid = { .min_access_size = 4, .max_access_size = 4 },
};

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
    case 0x004: {
        int64_t ns = qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL) - dwt_base_ns;
        return (uint32_t)muldiv64(ns, cpu_hz, NANOSECONDS_PER_SECOND);
    }
    }
    return 0;
}

static void dwt_write(void *opaque, hwaddr off, uint64_t val, unsigned size)
{
    if (off == 0x000) {
        dwt_ctrl = val;
    } else if (off == 0x004) {
        dwt_base_ns = qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL)
            - (int64_t)muldiv64(val, NANOSECONDS_PER_SECOND, cpu_hz);
    }
}

static const MemoryRegionOps dwt_ops = {
    .read = dwt_read,
    .write = dwt_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .valid = { .min_access_size = 4, .max_access_size = 4 },
};

/****************************************************************
 * GPIO: STM32F1 layout (CRL, CRH, IDR, ODR, BSRR, BRR, LCKR)
 ****************************************************************/

typedef struct {
    uint32_t cr[2], odr, ext;   /* ext: the outside world's levels */
    uint32_t ext_set;           /* pins whose ext level was set */
    MemoryRegion mr;
} GpioPort;
static GpioPort gpio[NPORTS];

/* A pin's configuration nibble: MODE 1:0 (0 input), CNF 3:2 */
static unsigned pin_cfg(int port, int pin)
{
    return (gpio[port].cr[pin / 8] >> ((pin % 8) * 4)) & 0xf;
}

/* As the STM32 MODER codes the page decodes: 0 input, 1 output, 2 alt, 3 analog */
static unsigned pin_mode(int port, int pin)
{
    unsigned c = pin_cfg(port, pin);
    if (!(c & 3)) {
        return (c >> 2) == 0 ? 3 : 0;
    }
    return (c & 8) ? 2 : 1;
}

static bool tmc_uart_level(int port, int pin, int *level);

static int pin_level(int port, int pin)
{
    GpioPort *g = &gpio[port];
    unsigned c = pin_cfg(port, pin);
    int level;
    if (c & 3) {
        return (g->odr >> pin) & 1;  /* an output reads what it drives */
    }
    if (tmc_uart_level(port, pin, &level)) {
        return level;                /* a stepper driver's UART line */
    }
    if (g->ext_set & (1u << pin)) {
        return (g->ext >> pin) & 1;
    }
    if ((c >> 2) == 2) {
        return (g->odr >> pin) & 1;  /* pull: ODR picks up (1) or down (0) */
    }
    return 0;
}

static void heaters_advance(void);
static void motion_gpio(int port, uint32_t old_odr);

/* Pins whose level changes don't go out as events (the step pins: the
 * motion's positions go to the host instead) */
static uint32_t quiet_pins[NPORTS];

static void gpio_changed(int port, uint32_t old_odr, uint32_t old_cr[2])
{
    GpioPort *g = &gpio[port];
    for (int pin = 0; pin < 16; pin++) {
        unsigned was = (old_cr[pin / 8] >> ((pin % 8) * 4)) & 0xf;
        if (was != pin_cfg(port, pin)) {
            kiln_event(EV_GPIO_MODE, port, pin, pin_mode(port, pin));
        }
        if (((old_odr ^ g->odr) >> pin) & 1 || was != pin_cfg(port, pin)) {
            if (pin_mode(port, pin) == 1 && !((quiet_pins[port] >> pin) & 1)) {
                int level = (g->odr >> pin) & 1;
                kiln_event(EV_GPIO_LEVEL, port, pin, level);
            }
        }
    }
}

static uint64_t gpio_read(void *opaque, hwaddr off, unsigned size)
{
    int port = (uintptr_t)opaque;
    GpioPort *g = &gpio[port];
    switch (off) {
    case 0x00: case 0x04:
        return g->cr[off / 4];
    case 0x08: {
        uint32_t v = 0;
        for (int pin = 0; pin < 16; pin++) {
            v |= (uint32_t)pin_level(port, pin) << pin;
        }
        return v;
    }
    case 0x0c:
        return g->odr;
    }
    return 0;
}

static void gpio_write(void *opaque, hwaddr off, uint64_t val, unsigned size)
{
    int port = (uintptr_t)opaque;
    GpioPort *g = &gpio[port];
    uint32_t old_odr = g->odr, old_cr[2] = { g->cr[0], g->cr[1] };
    heaters_advance(); /* the heaters up to now on the outputs as they were */
    switch (off) {
    case 0x00: case 0x04:
        g->cr[off / 4] = val;
        break;
    case 0x0c:
        g->odr = val & 0xffff;
        break;
    case 0x10: /* BSRR: set low half, reset high half (set wins) */
        g->odr = (g->odr & ~(val >> 16)) | (val & 0xffff);
        break;
    case 0x14: /* BRR */
        g->odr &= ~(val & 0xffff);
        break;
    default:
        return;
    }
    motion_gpio(port, old_odr);
    gpio_changed(port, old_odr, old_cr);
}

static const MemoryRegionOps gpio_ops = {
    .read = gpio_read,
    .write = gpio_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .valid = { .min_access_size = 2, .max_access_size = 4 },
};

static void gpio_set_input(int port, int pin, int level)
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
        gpio[p].cr[0] = gpio[p].cr[1] = 0x44444444; /* floating inputs */
        gpio[p].odr = 0;
    }
}

/****************************************************************
 * The host link USART (UART5 on the main board, USART3 on a
 * toolhead in the simulator's serial build): STM32F1 layout (SR, DR, BRR, CR1, CR2, CR3)
 ****************************************************************/

#define SR_RXNE (1u << 5)
#define SR_TC   (1u << 6)
#define SR_TXE  (1u << 7)
#define CR1_RE  (1u << 2)
#define CR1_RXNEIE (1u << 5)
#define CR1_TCIE (1u << 6)
#define CR1_TXEIE (1u << 7)
#define CR1_UE  (1u << 13)

static MemoryRegion usart_mr;
static CharFrontend usart_chr;
static uint32_t u_sr = SR_TXE | SR_TC, u_dr, u_brr, u_cr1, u_cr2, u_cr3;
static qemu_irq usart_irq;

static void usart_update(void)
{
    bool on = ((u_sr & SR_RXNE) && (u_cr1 & CR1_RXNEIE))
        || ((u_sr & SR_TXE) && (u_cr1 & CR1_TXEIE))
        || ((u_sr & SR_TC) && (u_cr1 & CR1_TCIE));
    qemu_set_irq(usart_irq, on);
}

static int usart_can_receive(void *opaque)
{
    return (u_cr1 & CR1_UE) && (u_cr1 & CR1_RE) && !(u_sr & SR_RXNE);
}

static void usart_receive(void *opaque, const uint8_t *buf, int size)
{
    u_dr = buf[0];
    u_sr |= SR_RXNE;
    usart_update();
}

static int usart_bridge_can_receive(void)
{
    return usart_can_receive(NULL);
}

static void usart_bridge_receive(uint8_t ch)
{
    usart_receive(NULL, &ch, 1);
}

static uint64_t usart_read(void *opaque, hwaddr off, unsigned size)
{
    switch (off) {
    case 0x00:
        return u_sr;
    case 0x04: {
        uint32_t v = u_dr;
        u_sr &= ~SR_RXNE;
        usart_update();
        if (!KB) {
            qemu_chr_fe_accept_input(&usart_chr);
        }
        return v;
    }
    case 0x08:
        return u_brr;
    case 0x0c:
        return u_cr1;
    case 0x10:
        return u_cr2;
    case 0x14:
        return u_cr3;
    }
    return 0;
}

static void usart_write(void *opaque, hwaddr off, uint64_t val, unsigned size)
{
    switch (off) {
    case 0x00:
        u_sr &= val | ~(SR_TC | SR_RXNE); /* TC, RXNE clear by writing 0 */
        break;
    case 0x04: {
        uint8_t ch = val;
        if (!kiln_serial_tx(ch)) {
            qemu_chr_fe_write_all(&usart_chr, &ch, 1);
        }
        u_sr |= SR_TXE | SR_TC; /* sent at once */
        break;
    }
    case 0x08:
        u_brr = val;
        break;
    case 0x0c:
        u_cr1 = val;
        break;
    case 0x10:
        u_cr2 = val;
        break;
    case 0x14:
        u_cr3 = val;
        break;
    }
    usart_update();
    /*
     * The chardev stops watching its input while the USART can't take a
     * byte (disabled, or RXNE set) and looks again only when told: a host
     * that connects before the firmware turns the USART on would otherwise
     * never be read. Under icount nothing else wakes the main loop.
     */
    if (!KB && (off == 0x00 || off == 0x0c) && usart_can_receive(NULL)) {
        qemu_chr_fe_accept_input(&usart_chr);
    }
}

static const MemoryRegionOps usart_ops = {
    .read = usart_read,
    .write = usart_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .valid = { .min_access_size = 1, .max_access_size = 4 },
};

/****************************************************************
 * The independent watchdog (40 kHz LSI): a reset when it isn't fed
 ****************************************************************/

static MemoryRegion iwdg_mr;
static QEMUTimer *iwdg_timer;
static uint32_t iwdg_pr, iwdg_rlr = 0xfff;
static bool iwdg_running;

static void iwdg_feed(void)
{
    if (!iwdg_running) {
        return;
    }
    uint64_t ticks = (uint64_t)(iwdg_rlr + 1) * (4u << MIN(iwdg_pr, 6u));
    timer_mod(iwdg_timer, qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL)
              + muldiv64(ticks, NANOSECONDS_PER_SECOND, 40000));
}

static void iwdg_expired(void *opaque)
{
    qemu_log_mask(LOG_GUEST_ERROR, "kiln-u1: the watchdog wasn't fed: reset\n");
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
 * Analog inputs: what the ADC reads on each pin. Until the world
 * drives them (heaters, docks), every pin reads a 100k NTC with a
 * 4.7k pull-up at 25 C.
 ****************************************************************/

#define ADC1_BASE 0x40012400
#define ADC2_BASE 0x40012800
#define ANALOG_IDLE 3911
static uint16_t analog_level[NPORTS][16];

static uint32_t analog_now(int port, int pin)
{
    return analog_level[port][pin];
}

/* The chip's temperature sensor (ADC channel 16) at 35 C: V25 1.43 V,
 * 4.3 mV/C falling, of 3.3 V */
static uint16_t chip_temp_level(void)
{
    double v = 1.43 - 0.0043 * (35.0 - 25.0);
    return (uint16_t)lround(v / 3.3 * 4095.0);
}

/****************************************************************
 * ADC1/ADC2: STM32F1 layout (SR, CR2, SQR3, DR)
 ****************************************************************/

#define A_SR    0x00
#define A_CR2   0x08
#define A_SQR3  0x34
#define A_DR    0x4c
#define SR_EOC  0x02
#define SR_STRT 0x10
#define CR2_ADON   (1u << 0)
#define CR2_CAL    (1u << 2)
#define CR2_RSTCAL (1u << 3)
#define CR2_SWSTART (1u << 22)

typedef struct {
    uint32_t reg[0x50 / 4];
    QEMUTimer *done;
    MemoryRegion mr;
} F1Adc;
static F1Adc adcs[2];

static void adc_done(void *opaque)
{
    F1Adc *a = opaque;
    unsigned ch = a->reg[A_SQR3 / 4] & 0x1f;
    uint32_t v = 0;
    if (ch < 8) {             /* PA0-PA7 */
        v = analog_now(0, ch);
    } else if (ch < 10) {     /* PB0-PB1 */
        v = analog_now(1, ch - 8);
    } else if (ch < 16) {     /* PC0-PC5 */
        v = analog_now(2, ch - 10);
    } else if (ch == 16) {    /* the temperature sensor */
        v = chip_temp_level();
    } else if (ch == 17) {    /* Vrefint, 1.2 V */
        v = 1489;
    }
    a->reg[A_DR / 4] = v;
    a->reg[A_SR / 4] |= SR_EOC;
}

static uint64_t adc_read(void *opaque, hwaddr off, unsigned size)
{
    F1Adc *a = opaque;
    if (off >= sizeof(a->reg)) {
        return 0;
    }
    uint32_t v = a->reg[off / 4];
    if (off == A_DR) {
        a->reg[A_SR / 4] &= ~SR_EOC; /* reading DR clears EOC */
    }
    return v;
}

static void adc_write(void *opaque, hwaddr off, uint64_t val, unsigned size)
{
    F1Adc *a = opaque;
    if (off >= sizeof(a->reg)) {
        return;
    }
    if (off == A_SR) {
        a->reg[A_SR / 4] &= val; /* the flags clear by writing 0 */
        return;
    }
    if (off == A_CR2) {
        val &= ~(CR2_CAL | CR2_RSTCAL); /* calibration: done at once */
        if ((val & CR2_SWSTART) && (a->reg[A_CR2 / 4] & CR2_ADON)) {
            a->reg[A_SR / 4] |= SR_STRT;
            a->reg[A_SR / 4] &= ~SR_EOC;
            timer_mod(a->done, qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL) + 14000);
        }
        val &= ~CR2_SWSTART;
    }
    a->reg[off / 4] = val;
}

static const MemoryRegionOps adc_ops = {
    .read = adc_read,
    .write = adc_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .valid = { .min_access_size = 4, .max_access_size = 4 },
};

/****************************************************************
 * SPI (STM32F1 layout: CR1, CR2, SR, DR), byte at a time: a write to DR
 * is answered at once by the device whose chip select is low. On the main
 * board: the X and Y drivers, TMC2240s on spi2 (CS PB12) and spi4
 * (0x40004000 on the AT32F403A, CS PE12). The toolhead's accelerometer
 * (spi1, CS PA4) has no model yet: it reads 0.
 ****************************************************************/

#define SPI_SR_RXNE 0x01
#define SPI_SR_TXE  0x02

/* A TMC2240 on SPI: 40-bit datagrams (an address byte, bit 7 = write,
 * then 32 bits MSB first). The reply to each datagram is the status byte
 * and the register the previous datagram named, as the chip answers. */
typedef struct {
    int cs_port, cs_pin;
    uint32_t reg[128];
    uint8_t in[5], out[5];
    int pos;
    uint8_t last;
} Tmc2240;

typedef struct {
    hwaddr base;
    uint32_t cr1, cr2, sr, dr;
    Tmc2240 *dev;           /* on this bus, or NULL */
    MemoryRegion mr;
} F1Spi;

static Tmc2240 tmc_x = { .cs_port = 1, .cs_pin = 12 };
static Tmc2240 tmc_y = { .cs_port = 4, .cs_pin = 12 };
static F1Spi spis[3];
static int nspis;

static void tmc2240_reset(Tmc2240 *t)
{
    memset(t->reg, 0, sizeof(t->reg));
    t->reg[0x04] = 0x40000000;          /* IOIN: VERSION 0x40 */
    t->reg[0x51] = 2038 + 231;          /* ADC_TEMP: 30 C */
    t->reg[0x50] = 0x00000a3c;          /* ADC_VSUPPLY_AIN: 24 V */
    t->pos = 0;
    t->last = 0;
}

static void tmc2240_cs(Tmc2240 *t, int level)
{
    if (!level) {                       /* selected: a new datagram */
        uint32_t v = t->reg[t->last & 0x7f];
        t->out[0] = 0;                  /* SPI_STATUS: all clear */
        t->out[1] = v >> 24;
        t->out[2] = v >> 16;
        t->out[3] = v >> 8;
        t->out[4] = v;
        t->pos = 0;
    }
}

static uint8_t tmc2240_byte(Tmc2240 *t, uint8_t b)
{
    if (t->pos >= 5) {
        return 0;
    }
    uint8_t r = t->out[t->pos];
    t->in[t->pos++] = b;
    if (t->pos == 5) {
        uint8_t a = t->in[0] & 0x7f;
        uint32_t v = ldl_be_p(&t->in[1]);
        if ((t->in[0] & 0x80) && a != 0x04 && a != 0x50 && a != 0x51) {
            t->reg[a] = v;
            if (a == 0x01) {
                t->reg[a] = 0;          /* GSTAT: write 1 to clear */
            }
        }
        t->last = a;
    }
    return r;
}

static uint64_t spi_read(void *opaque, hwaddr off, unsigned size)
{
    F1Spi *sp = opaque;
    switch (off) {
    case 0x00: return sp->cr1;
    case 0x04: return sp->cr2;
    case 0x08: return sp->sr;
    case 0x0c:
        sp->sr &= ~SPI_SR_RXNE;
        return sp->dr;
    }
    return 0;
}

static void spi_write(void *opaque, hwaddr off, uint64_t val, unsigned size)
{
    F1Spi *sp = opaque;
    switch (off) {
    case 0x00: sp->cr1 = val; break;
    case 0x04: sp->cr2 = val; break;
    case 0x08: sp->sr &= val | ~0x10u; break;   /* CRCERR clears by 0 */
    case 0x0c: {
        Tmc2240 *t = sp->dev;
        bool sel = t && !pin_level(t->cs_port, t->cs_pin);
        sp->dr = sel ? tmc2240_byte(t, val) : 0;
        sp->sr |= SPI_SR_RXNE | SPI_SR_TXE;
        break;
    }
    }
}

static const MemoryRegionOps spi_ops = {
    .read = spi_read,
    .write = spi_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .valid = { .min_access_size = 1, .max_access_size = 4 },
};

static void spi_add(MemoryRegion *sys, hwaddr base, Tmc2240 *dev)
{
    F1Spi *sp = &spis[nspis++];
    sp->base = base;
    sp->dev = dev;
    memory_region_init_io(&sp->mr, NULL, &spi_ops, sp, "u1.spi", 0x400);
    memory_region_add_subregion_overlap(sys, base, &sp->mr, 1);
}

static void spi_reset(void)
{
    for (int i = 0; i < nspis; i++) {
        spis[i].cr1 = spis[i].cr2 = spis[i].dr = 0;
        spis[i].sr = SPI_SR_TXE;
    }
    tmc2240_reset(&tmc_x);
    tmc2240_reset(&tmc_y);
}

/* Chip selects: a falling edge starts a datagram */
static void spi_cs_changed(int port, uint32_t old_odr)
{
    Tmc2240 *ts[2] = { &tmc_x, &tmc_y };
    for (int i = 0; i < 2; i++) {
        Tmc2240 *t = ts[i];
        if (port == t->cs_port && ((old_odr ^ gpio[port].odr) >> t->cs_pin) & 1) {
            tmc2240_cs(t, (gpio[port].odr >> t->cs_pin) & 1);
        }
    }
}

/****************************************************************
 * TMC2209s on single-wire UARTs (Klipper bit-bangs them, src/tmcuart.c:
 * 8N1 frames, LSB first): Z on the main board (PB4, address 0), the
 * extruder on each toolhead (PA15, address 3). The driver times the
 * request's edges, decodes it (sync, its address, the register with
 * bit 7 set for a write, 4 data bytes, CRC8), takes a write (IFCNT counts
 * it) and answers a read 8 bit times after the request (sync 0x05, master
 * address 0xff, register, data, CRC8) by the line's level at the virtual
 * time the MCU samples it. As kiln_flsun.c's V400 drivers.
 ****************************************************************/

#define TMCU_MAX_EDGES 128
typedef struct {
    int port, pin, addr;
    uint32_t reg[128];
    int64_t edge_ns[TMCU_MAX_EDGES];
    int nedges;
    int64_t bit_ns;
    int64_t reply_ns;      /* the reply's start bit (0: no reply) */
    uint8_t reply_bytes[8];
} Tmc2209;
static Tmc2209 tmcu;       /* this board's one driver on a UART */

static uint8_t tmc_crc8(const uint8_t *data, int len)
{
    uint8_t crc = 0;
    for (int i = 0; i < len; i++) {
        uint8_t b = data[i];
        for (int k = 0; k < 8; k++) {
            if ((crc >> 7) ^ (b & 1)) {
                crc = (crc << 1) ^ 0x07;
            } else {
                crc <<= 1;
            }
            b >>= 1;
        }
    }
    return crc;
}

static void tmc2209_reset(Tmc2209 *t)
{
    memset(t->reg, 0, sizeof(t->reg));
    t->nedges = 0;
    t->reply_ns = 0;
}

static uint32_t tmc2209_read(Tmc2209 *t, unsigned addr)
{
    switch (addr) {
    case 0x06:                          /* IOIN: VERSION 0x21 */
        return 0x21u << 24;
    case 0x12:                          /* TSTEP: standing still */
        return 0xfffff;
    case 0x6f: {                        /* DRV_STATUS: stst, CS_ACTUAL */
        uint32_t ihold = t->reg[0x10] & 0x1f;
        return (1u << 31) | (ihold << 16);
    }
    }
    return t->reg[addr];
}

/* The request's frames from its edges (the first edge: the sync byte's
 * start bit; Klipper's sync 0xf5 gives the bit time over its first five
 * edges). Returns the frames decoded. */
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
        int64_t dt = t->edge_ns[i + 1] - t->edge_ns[i];
        int k = (int)((dt + b / 2) / b);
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

static void tmc_uart_finish(Tmc2209 *t)
{
    uint8_t m[8];
    int frames = tmc_uart_frames(t, m, 8);
    int64_t start = t->nedges ? t->edge_ns[0] : 0;
    t->nedges = 0;
    if (frames < 4 || (m[0] & 0x0f) != 0x05 || m[1] != t->addr) {
        qemu_log("kiln-u1: tmc2209: not a request for %d (%d frames)\n", t->addr, frames);
        return;
    }
    bool write = m[2] & 0x80;
    unsigned addr = m[2] & 0x7f;
    int len = write ? 8 : 4;
    if (frames < len || tmc_crc8(m, len - 1) != m[len - 1]) {
        qemu_log("kiln-u1: tmc2209: bad request (%d frames, crc)\n", frames);
        return;
    }
    if (write) {
        if (addr != 0x06 && addr != 0x02) {
            t->reg[addr] = ldl_be_p(m + 3);
            if (addr == 0x01) {
                t->reg[addr] = 0;       /* GSTAT: write 1 to clear */
            }
        }
        t->reg[0x02] = (t->reg[0x02] + 1) & 0xff;   /* IFCNT */
        return;
    }
    uint32_t v = tmc2209_read(t, addr);
    t->reply_bytes[0] = 0x05;
    t->reply_bytes[1] = 0xff;
    t->reply_bytes[2] = addr;
    stl_be_p(t->reply_bytes + 3, v);
    t->reply_bytes[7] = tmc_crc8(t->reply_bytes, 7);
    t->reply_ns = start + (len * 10 + 8) * t->bit_ns + t->bit_ns / 2;
}

static void tmc_uart_gpio(int port, uint32_t old_odr)
{
    Tmc2209 *t = &tmcu;
    if (t->port != port || !(((old_odr ^ gpio[port].odr) >> t->pin) & 1)
        || pin_mode(port, t->pin) != 1) {
        return;
    }
    int64_t now = qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL);
    if (t->nedges && t->bit_ns && now - t->edge_ns[t->nedges - 1] > 12 * t->bit_ns) {
        tmc_uart_finish(t);   /* a write, done long ago */
    }
    if (t->nedges == 0) {
        t->reply_ns = 0;
        if ((gpio[port].odr >> t->pin) & 1) {
            return;           /* not a start bit */
        }
    }
    if (t->nedges < TMCU_MAX_EDGES) {
        t->edge_ns[t->nedges++] = now;
    }
    if (t->nedges == 5) {
        t->bit_ns = (t->edge_ns[4] - t->edge_ns[0]) / 4;
    }
}

/****************************************************************
 * bxCAN (CAN1 0x40006400, CAN2 0x40006800): the main board brings up
 * CAN2 on PB5/PB6. Nothing is on the bus: init and sleep requests are
 * acknowledged at once, the transmit mailboxes stay empty, nothing
 * arrives.
 ****************************************************************/

#define CAN1_BASE 0x40006400
static MemoryRegion can_mr[2];

static uint64_t can_read(void *opaque, hwaddr off, unsigned size)
{
    hwaddr base = (hwaddr)(uintptr_t)opaque;
    uint32_t v = store_get(base + off);
    if (off == 0x04) { /* MSR: INAK follows INRQ, SLAK follows SLEEP */
        uint32_t mcr = store_get(base);
        v = (v & ~3u) | (mcr & 3);
    } else if (off == 0x08) { /* TSR: TME0-2, mailboxes empty */
        v |= 7u << 26;
    } else if (off == 0x0c || off == 0x10) { /* RF0R/RF1R: no messages */
        v &= ~3u;
    }
    return v;
}

static void can_write(void *opaque, hwaddr off, uint64_t val, unsigned size)
{
    store_set((hwaddr)(uintptr_t)opaque + off, val);
}

static const MemoryRegionOps can_ops = {
    .read = can_read,
    .write = can_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .valid = { .min_access_size = 1, .max_access_size = 4 },
};

/****************************************************************
 * The board's world: nothing yet (docs/u1-plan.md)
 ****************************************************************/

static bool tmc_uart_level(int port, int pin, int *level)
{
    Tmc2209 *t = &tmcu;
    if (t->port != port || t->pin != pin) {
        return false;
    }
    if (t->nedges) {
        tmc_uart_finish(t);   /* the MCU listens: the request is done */
    }
    *level = 1;
    if (t->reply_ns) {
        int64_t now = qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL);
        int64_t k = now >= t->reply_ns ? (now - t->reply_ns) / t->bit_ns : -1;
        if (k >= 0 && k < 80) {
            int f = k / 10, bit = k % 10;
            *level = bit == 0 ? 0 : bit == 9 ? 1 : (t->reply_bytes[f] >> (bit - 1)) & 1;
        } else if (k >= 80) {
            t->reply_ns = 0;
        }
    }
    return true;
}

static void heaters_advance(void)
{
}

static void motion_gpio(int port, uint32_t old_odr)
{
    if (board == &board_main) {
        spi_cs_changed(port, old_odr);
    }
    tmc_uart_gpio(port, old_odr);
}

static void analog_set(int port, int pin, uint32_t level)
{
    if (port >= 0 && port < NPORTS && pin >= 0 && pin < 16) {
        analog_level[port][pin] = MIN(level >> 4, 4095u); /* 16 bit in */
    }
}

/****************************************************************
 * Reset and the machine
 ****************************************************************/

static void kiln_u1_reset(void *opaque)
{
    g_hash_table_remove_all(regs);
    store_set(RCC_BASE + 0x00, 0x83); /* HICK on */
    gpio_reset();
    spi_reset();
    tmc2209_reset(&tmcu);
    for (int i = 0; i < 2; i++) {
        memset(adcs[i].reg, 0, sizeof(adcs[i].reg));
        timer_del(adcs[i].done);
    }
    u_sr = SR_TXE | SR_TC;
    u_cr1 = u_cr2 = u_cr3 = u_brr = u_dr = 0;
    usart_update();
    timer_del(iwdg_timer);
    iwdg_running = false;
    iwdg_pr = 0;
    iwdg_rlr = 0xfff;
    dwt_ctrl = 0;
    dwt_base_ns = qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL);
    kiln_event(EV_RESET, 0, 0, 0);
}

static void kiln_u1_init(MachineState *machine, const U1Board *b)
{
    board = b;
    cpu_hz = b->hz;
    MemoryRegion *sys = get_system_memory();
    Clock *cpuclk = clock_new(OBJECT(machine), "CPUCLK");
    Clock *refclk = clock_new(OBJECT(machine), "REFCLK");
    clock_set_hz(cpuclk, cpu_hz);
    clock_set_hz(refclk, cpu_hz / 8);

    memory_region_init_rom(&flash, NULL, "u1.flash", b->flash, &error_fatal);
    memset(memory_region_get_ram_ptr(&flash), 0xff, b->flash); /* erased */
    memory_region_add_subregion(sys, FLASH_BASE, &flash);
    memory_region_init_alias(&flash_alias, NULL, "u1.flash.alias", &flash, 0, b->flash);
    memory_region_add_subregion(sys, 0, &flash_alias);
    memory_region_init_ram(&sram, NULL, "u1.sram", b->sram, &error_fatal);
    memory_region_add_subregion(sys, SRAM_BASE, &sram);
    /* system memory: flash size (KiB) at 0x7e0, the unique ID at 0x7e8 */
    memory_region_init_rom(&sysmem, NULL, "u1.sysmem", SYSMEM_SIZE, &error_fatal);
    memory_region_add_subregion(sys, SYSMEM_BASE, &sysmem);
    uint8_t *sm = memory_region_get_ram_ptr(&sysmem);
    memset(sm, 0xff, SYSMEM_SIZE);
    stw_le_p(sm + 0x7e0, b->flash / KiB);
    const char *unit = getenv("KILN_U1_UNIT"); /* the toolhead: 0-3 */
    const uint8_t uid[12] = { 'K', 'i', 'l', 'n', 'S', 'i', 'm', 0, 'U', '1', b->uid,
                              unit ? (uint8_t)atoi(unit) : 0 };
    memcpy(sm + 0x7e8, uid, sizeof(uid));

    regs = g_hash_table_new(g_direct_hash, g_direct_equal);
    touched = g_hash_table_new(g_direct_hash, g_direct_equal);
    memory_region_init_io(&periph_mr, NULL, &periph_ops, NULL, "u1.periph", PERIPH_SIZE);
    memory_region_add_subregion_overlap(sys, PERIPH_BASE, &periph_mr, -1);
    memory_region_init_io(&rcc_mr, NULL, &rcc_ops, NULL, "u1.crm", 0x400);
    memory_region_add_subregion_overlap(sys, RCC_BASE, &rcc_mr, 1);
    for (int p = 0; p < NPORTS; p++) {
        memory_region_init_io(&gpio[p].mr, NULL, &gpio_ops, (void *)(uintptr_t)p, "u1.gpio", 0x400);
        memory_region_add_subregion_overlap(sys, GPIO_BASE + 0x400 * p, &gpio[p].mr, 1);
    }
    memory_region_init_io(&usart_mr, NULL, &usart_ops, NULL, "u1.usart", 0x400);
    memory_region_add_subregion_overlap(sys, b->usart, &usart_mr, 1);
    for (int i = 0; i < 2; i++) {
        hwaddr base = CAN1_BASE + 0x400 * i;
        memory_region_init_io(&can_mr[i], NULL, &can_ops, (void *)(uintptr_t)base, "u1.can", 0x400);
        memory_region_add_subregion_overlap(sys, base, &can_mr[i], 1);
    }
    for (int p = 0; p < NPORTS; p++) {
        for (int i = 0; i < 16; i++) {
            analog_level[p][i] = ANALOG_IDLE;
        }
    }
    for (int i = 0; i < 2; i++) {
        adcs[i].done = timer_new_ns(QEMU_CLOCK_VIRTUAL, adc_done, &adcs[i]);
        memory_region_init_io(&adcs[i].mr, NULL, &adc_ops, &adcs[i], "u1.adc", 0x400);
        memory_region_add_subregion_overlap(sys, i ? ADC2_BASE : ADC1_BASE, &adcs[i].mr, 1);
    }
    if (b == &board_main) {         /* Z: PB4, address 0 */
        tmcu.port = 1, tmcu.pin = 4, tmcu.addr = 0;
    } else {                        /* the extruder: PA15, address 3 */
        tmcu.port = 0, tmcu.pin = 15, tmcu.addr = 3;
    }
    if (b == &board_main) {
        spi_add(sys, 0x40003800, &tmc_x);  /* spi2 */
        spi_add(sys, 0x40004000, &tmc_y);  /* spi4 */
    } else {
        spi_add(sys, 0x40013000, NULL);    /* spi1: the accelerometer */
    }
    memory_region_init_io(&iwdg_mr, NULL, &iwdg_ops, NULL, "u1.wdt", 0x400);
    memory_region_add_subregion_overlap(sys, IWDG_BASE, &iwdg_mr, 1);
    iwdg_timer = timer_new_ns(QEMU_CLOCK_VIRTUAL, iwdg_expired, NULL);

    object_initialize_child(OBJECT(machine), "armv7m", &armv7m, TYPE_ARMV7M);
    DeviceState *dev = DEVICE(&armv7m);
    qdev_prop_set_uint32(dev, "num-irq", NUM_IRQ);
    qdev_prop_set_uint8(dev, "num-prio-bits", 4);
    qdev_prop_set_string(dev, "cpu-type", ARM_CPU_TYPE_NAME("cortex-m4"));
    icount_relaxed_io = !getenv("KILN_EXACT_IO");
    qdev_prop_set_uint32(dev, "init-svtor", FLASH_BASE);
    qdev_prop_set_uint32(dev, "init-nsvtor", FLASH_BASE);
    qdev_connect_clock_in(dev, "cpuclk", cpuclk);
    qdev_connect_clock_in(dev, "refclk", refclk);
    object_property_set_link(OBJECT(&armv7m), "memory", OBJECT(sys), &error_abort);
    sysbus_realize(SYS_BUS_DEVICE(&armv7m), &error_fatal);
    memory_region_init_io(&dwt_mr, NULL, &dwt_ops, NULL, "u1.dwt", 0x1000);
    memory_region_add_subregion_overlap(&armv7m.container, DWT_BASE, &dwt_mr, 0);

    static const KilnHostHooks hooks = { .level = gpio_set_input, .analog = analog_set };
    kiln_common_init(&hooks);
    qemu_register_reset(kiln_u1_reset, NULL);
    usart_irq = qdev_get_gpio_in(dev, b->usart_irq);
    if (KB) {
        kiln_serial_attach(usart_bridge_can_receive, usart_bridge_receive, 921600);
    } else {
        qemu_chr_fe_init(&usart_chr, serial_hd(0), &error_fatal);
        qemu_chr_fe_set_handlers(&usart_chr, usart_can_receive, usart_receive,
                                 NULL, NULL, NULL, NULL, true);
    }

    /* -kernel: a klipper.bin, linked at 0x08000000 */
    armv7m_load_kernel(armv7m.cpu, machine->kernel_filename, FLASH_BASE, b->flash);
}

static void kiln_u1_main_init(MachineState *machine)
{
    kiln_u1_init(machine, &board_main);
}

static void kiln_u1_head_init(MachineState *machine)
{
    kiln_u1_init(machine, &board_head);
}

static void kiln_u1_main_machine_init(MachineClass *mc)
{
    static const char * const valid_cpu_types[] = { ARM_CPU_TYPE_NAME("cortex-m4"), NULL };
    mc->desc = board_main.desc;
    mc->init = kiln_u1_main_init;
    mc->valid_cpu_types = valid_cpu_types;
    mc->default_ram_size = 0;
}
DEFINE_MACHINE_ARM("kiln-u1-main", kiln_u1_main_machine_init)

static void kiln_u1_head_machine_init(MachineClass *mc)
{
    static const char * const valid_cpu_types[] = { ARM_CPU_TYPE_NAME("cortex-m4"), NULL };
    mc->desc = board_head.desc;
    mc->init = kiln_u1_head_init;
    mc->valid_cpu_types = valid_cpu_types;
    mc->default_ram_size = 0;
}
DEFINE_MACHINE_ARM("kiln-u1-head", kiln_u1_head_machine_init)
