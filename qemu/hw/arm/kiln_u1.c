/*
 * Kiln simulator: the Snapmaker U1's boards.
 *
 * kiln-u1-main: the main board's AT32F403A (Cortex-M4F, 240 MHz, 1 MiB
 * flash, 96 KiB SRAM), Klipper at 0x08000000 (no boot loader), its host
 * link UART5 (PB8/PB9, 921600; /dev/ttyS6 on the printer).
 * kiln-u1-head: a toolhead's AT32F415 (Cortex-M4, 144 MHz, 128 KiB flash,
 * 32 KiB SRAM). Snapmaker's power-loss record sits in the last two
 * flash sectors (0x080ff000 / 0x0801f800): flash reads there must work.
 * The real toolheads talk USB CDC (OTG FS, PA11/PA12): the head machine
 * models the OTG core and the SoC's host at the cable's other end, so it
 * runs Snapmaker's own build (lava/at32f415_config); a USART3 build
 * (PB10/PB11, 921600) works too.
 *
 * Both chips keep the STM32F1 register layout Klipper's stm32 port uses
 * (Snapmaker builds them as MACH_AT32F403A / MACH_AT32F415): the CRM's
 * ready bits sit where the RCC's do, the GPIO, USART and watchdog are
 * F1-style. Modeled so far: flash, SRAM, system memory (flash size, unique
 * ID), the CRM's ready bits, the DWT cycle counter (Klipper's clock), GPIO
 * A-G, ADC1/ADC2, SPI with the X/Y TMC2240s, the TMC2209s on UART (Z, the
 * extruders), the host link USART (with its IDLE line detection and, on
 * the main board, DMA1's receive into memory: Snapmaker's 2.2.0 firmware
 * takes UART5 that way), the toolhead's USB OTG FS with its host, a
 * bxCAN stub and the watchdog; other peripherals are a
 * sparse register store whose first use is logged (-d unimp). The
 * board's supply (lava_io MAIN_MCU_POWER / HEAD_MCU_POWER) switches
 * through kiln_common's supply record: off holds the core in an idle
 * loop in system memory.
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
    .desc = "Kiln simulator: Snapmaker U1 toolhead (AT32F415, USB or serial build)",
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
static void feeders_advance(void);
static void fans_advance(void);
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
        feeders_advance(); /* the tachometers as of now */
        fans_advance();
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
    feeders_advance(); /* and the feeders' motors */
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

#define SR_IDLE (1u << 4)
#define SR_RXNE (1u << 5)
#define SR_TC   (1u << 6)
#define SR_TXE  (1u << 7)
#define CR1_RE  (1u << 2)
#define CR1_IDLEIE (1u << 4)
#define CR1_RXNEIE (1u << 5)
#define CR3_DMAR (1u << 6)
#define LINK_FRAME_NS (10 * NANOSECONDS_PER_SECOND / 921600)  /* 8N1 at the link's baud */
#define CR1_TCIE (1u << 6)
#define CR1_TXEIE (1u << 7)
#define CR1_UE  (1u << 13)

static MemoryRegion usart_mr;
static CharFrontend usart_chr;
static uint32_t u_sr = SR_TXE | SR_TC, u_dr, u_brr, u_cr1, u_cr2, u_cr3;
static qemu_irq usart_irq;
/*
 * IDLE, as the chip has it: set once the line goes quiet for a frame after
 * data came in, cleared by a read of SR followed by a read of DR (a DMA
 * transfer reads DR too), and not set again until new data comes in.
 */
static QEMUTimer *usart_idle_timer;
static bool u_rx_since_idle, u_idle_sr_read;

static bool dma_rx_ready(void);
static void dma_rx_put(uint8_t ch);

static void usart_update(void)
{
    bool on = ((u_sr & SR_RXNE) && (u_cr1 & CR1_RXNEIE))
        || ((u_sr & SR_TXE) && (u_cr1 & CR1_TXEIE))
        || ((u_sr & SR_TC) && (u_cr1 & CR1_TCIE))
        || ((u_sr & SR_IDLE) && (u_cr1 & CR1_IDLEIE));
    qemu_set_irq(usart_irq, on);
}

static void usart_idle(void *opaque)
{
    if (u_rx_since_idle) {
        u_rx_since_idle = false;
        u_sr |= SR_IDLE;
        usart_update();
    }
}

static void usart_dr_read(void)
{
    if (u_idle_sr_read) {
        u_idle_sr_read = false;
        u_sr &= ~SR_IDLE;
    }
}

static int usart_can_receive(void *opaque)
{
    if (!(u_cr1 & CR1_UE) || !(u_cr1 & CR1_RE)) {
        return 0;
    }
    if (u_cr3 & CR3_DMAR) {
        return dma_rx_ready();      /* the channel takes each byte as it comes */
    }
    return !(u_sr & SR_RXNE);
}

static void usart_receive(void *opaque, const uint8_t *buf, int size)
{
    u_rx_since_idle = true;
    timer_mod(usart_idle_timer, qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL) + LINK_FRAME_NS);
    if ((u_cr3 & CR3_DMAR) && dma_rx_ready()) {
        /*
         * RXNE is set for the moment the channel takes to read DR: long
         * enough for the NVIC to latch the USART's interrupt (Snapmaker's
         * handler re-arms IDLEIE there, so the burst's IDLE wakes the
         * drain task)
         */
        u_sr |= SR_RXNE;
        usart_update();
        usart_dr_read();            /* the channel reads DR */
        dma_rx_put(buf[0]);
        u_sr &= ~SR_RXNE;
        usart_update();
        return;
    }
    u_dr = buf[0];
    u_sr |= SR_RXNE;
    usart_update();
}

static uint64_t usart_read(void *opaque, hwaddr off, unsigned size)
{
    switch (off) {
    case 0x00:
        if (u_sr & SR_IDLE) {
            u_idle_sr_read = true;
        }
        return u_sr;
    case 0x04: {
        uint32_t v = u_dr;
        usart_dr_read();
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
    if (!KB && (off == 0x00 || off == 0x0c || off == 0x14) && usart_can_receive(NULL)) {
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
 * DMA1 (the main board): seven channels, AT32F403A layout (STS, CLR, the
 * channels' CTRL/DTCNT/PADDR/MADDR from 0x08, 0x14 apart, the flexible
 * request selects SRC_SEL0/1 at 0xA0). Snapmaker's 2.2.0 firmware
 * (CONFIG_AT32_SERIAL_RX_DMA) takes the link's bytes this way: channel 3,
 * flexible request UART5_RX, a 4 KiB circular ring it reads by DTCNT and
 * the half/full flags, woken by the USART's IDLE interrupt. A channel moves
 * a peripheral's bytes only for that request: the others keep their
 * registers.
 ****************************************************************/

#define DMA1_ADDR       0x40020000
#define DMA_CHANNELS    7
#define DMA_CH_EN       (1u << 0)
#define DMA_CH_DTD      (1u << 4)   /* memory to peripheral */
#define DMA_CH_LM       (1u << 5)   /* loop: DTCNT reloads */
#define DMA_CH_MINCM    (1u << 7)
#define DMA_FLEX_EN     (1u << 24)  /* SRC_SEL1 */
#define DMA_REQ_UART5_RX 0x21
#define DMA_GF  1u
#define DMA_FDT 2u
#define DMA_HDT 4u
#define DMA1_IRQ        11          /* channel 1; channel n at 10 + n */

static MemoryRegion dma_mr;
static struct {
    uint32_t ctrl, dtcnt, paddr, maddr;
    uint32_t reload;                /* the count last written: loop mode's */
} dma_ch[DMA_CHANNELS];
static uint32_t dma_sts, dma_sel[2];
static qemu_irq dma_irq[DMA_CHANNELS];

static void dma_update(void)
{
    for (int c = 0; c < DMA_CHANNELS; c++) {
        /* FDT, HDT, DTERR and their enables share bit positions 1-3 */
        qemu_set_irq(dma_irq[c], ((dma_sts >> (4 * c)) & dma_ch[c].ctrl & 0xe) != 0);
    }
}

static int dma_rx_channel(void)
{
    if (!dma_irq[0] || !(dma_sel[1] & DMA_FLEX_EN)) {
        return -1;
    }
    for (int c = 0; c < DMA_CHANNELS; c++) {
        if (((dma_sel[c / 4] >> (8 * (c % 4))) & 0xff) == DMA_REQ_UART5_RX
            && (dma_ch[c].ctrl & DMA_CH_EN) && !(dma_ch[c].ctrl & DMA_CH_DTD)) {
            return c;
        }
    }
    return -1;
}

static bool dma_rx_ready(void)
{
    int c = dma_rx_channel();
    return c >= 0 && dma_ch[c].dtcnt;
}

static void dma_rx_put(uint8_t ch)
{
    int c = dma_rx_channel();
    if (c < 0 || !dma_ch[c].dtcnt) {
        return;
    }
    uint32_t n = dma_ch[c].reload - dma_ch[c].dtcnt;
    hwaddr a = dma_ch[c].maddr + ((dma_ch[c].ctrl & DMA_CH_MINCM) ? n : 0);
    address_space_write(&address_space_memory, a, MEMTXATTRS_UNSPECIFIED, &ch, 1);
    uint32_t f = 0;
    dma_ch[c].dtcnt--;
    if (dma_ch[c].dtcnt == dma_ch[c].reload / 2) {
        f |= DMA_HDT | DMA_GF;
    }
    if (dma_ch[c].dtcnt == 0) {
        f |= DMA_FDT | DMA_GF;
        if (dma_ch[c].ctrl & DMA_CH_LM) {
            dma_ch[c].dtcnt = dma_ch[c].reload;
        }
    }
    dma_sts |= f << (4 * c);
    dma_update();
}

static uint64_t dma_read(void *opaque, hwaddr off, unsigned size)
{
    if (off == 0x00) {
        return dma_sts;
    }
    if (off == 0xa0 || off == 0xa4) {
        return dma_sel[(off - 0xa0) / 4];
    }
    if (off >= 0x08 && off < 0x08 + 0x14 * DMA_CHANNELS) {
        int c = (off - 0x08) / 0x14;
        switch ((off - 0x08) % 0x14) {
        case 0x0: return dma_ch[c].ctrl;
        case 0x4: return dma_ch[c].dtcnt;
        case 0x8: return dma_ch[c].paddr;
        case 0xc: return dma_ch[c].maddr;
        }
    }
    return 0;
}

static void dma_write(void *opaque, hwaddr off, uint64_t val, unsigned size)
{
    if (off == 0x04) {              /* CLR: a channel's GF clears all its flags */
        for (int c = 0; c < DMA_CHANNELS; c++) {
            if (val & (DMA_GF << (4 * c))) {
                val |= 0xfu << (4 * c);
            }
        }
        dma_sts &= ~(uint32_t)val;
    } else if (off == 0xa0 || off == 0xa4) {
        dma_sel[(off - 0xa0) / 4] = val;
    } else if (off >= 0x08 && off < 0x08 + 0x14 * DMA_CHANNELS) {
        int c = (off - 0x08) / 0x14;
        switch ((off - 0x08) % 0x14) {
        case 0x0: dma_ch[c].ctrl = val & 0x7fff; break;
        case 0x4: dma_ch[c].dtcnt = dma_ch[c].reload = val & 0xffff; break;
        case 0x8: dma_ch[c].paddr = val; break;
        case 0xc: dma_ch[c].maddr = val; break;
        }
    }
    dma_update();
    if (!KB && usart_can_receive(NULL)) {
        qemu_chr_fe_accept_input(&usart_chr);
    }
}

static const MemoryRegionOps dma_ops = {
    .read = dma_read,
    .write = dma_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .valid = { .min_access_size = 4, .max_access_size = 4 },
};

static void dma_reset(void)
{
    memset(dma_ch, 0, sizeof(dma_ch));
    dma_sts = dma_sel[0] = dma_sel[1] = 0;
    if (dma_irq[0]) {
        dma_update();
    }
}

/****************************************************************
 * USB OTG FS: the toolhead's host link on the real board
 ****************************************************************/

/*
 * The AT32F415's OTGFS1 (a Synopsys DWC2 core, at 0x50000000, IRQ 67) in
 * device mode, as Klipper's usbotg.c drives it, and the U1's SoC at the
 * other end of the cable: its xHCI and Linux's cdc_acm folded into a
 * small host. Once the head's pull-up is on (GCCFG PWRDWN set, DCTL SDIS
 * clear) the host resets the bus, enumerates the head as Linux does
 * (descriptors, address, strings, configuration, the line state and
 * coding cdc_acm sets on open) and then moves the host link's bytes over
 * the bulk endpoints: 64-byte packets OUT whenever the firmware has its
 * OUT endpoint enabled, every IN packet the firmware queues.
 *
 * A USART build never turns the core on, so one machine runs either
 * firmware: the link's bytes go to the USART until the head is
 * configured over USB.
 *
 * The Rx FIFO is a queue of packets (status word and data), the Tx FIFOs
 * one buffer per IN endpoint; FIFO sizes are not enforced.
 */
#define OTG_BASE        0x50000000
#define OTG_SIZE        0x20000
#define OTG_IRQ         67
#define OTG_EPS         4
#define OTG_TXFIFO      256             /* bytes held per IN endpoint */
#define OTG_RXQ         16              /* packets in the Rx FIFO */
#define EP0_SIZE        16              /* Klipper's bMaxPacketSize0 */
#define EP_BULK_IN      1
#define EP_BULK_OUT     2
#define EP_ACM          3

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

#define PK_OUT          2               /* GRXSTSP packet status */
#define PK_OUT_DONE     3
#define PK_SETUP_DONE   4
#define PK_SETUP        6

#define USB_STEP_NS     3000            /* the host's turn-around */
#define USB_BYTE_NS     700             /* a byte on the wire at 12 Mbit/s, stuffing and all */

typedef struct {
    uint32_t ctl, intr, tsiz;
    uint8_t fifo[OTG_TXFIFO];
    int len;
} OtgIn;

typedef struct {
    uint32_t ctl, intr, tsiz;
} OtgOut;

typedef struct {
    uint32_t sts;                       /* the GRXSTSR/GRXSTSP word */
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
    bool rx_popped;                     /* the oldest packet's status read: its data next */
} otg;

/* The host: the SoC's side of the cable */
enum { UH_OFF, UH_SETTLE, UH_DATA_IN, UH_STATUS_OUT, UH_DATA_OUT, UH_STATUS_IN, UH_READY };

static struct {
    int phase;
    bool configured;
    int req;                            /* the enumeration's request */
    uint8_t setup[8];
    uint8_t buf[256];                   /* a control transfer's data */
    int got, want;
    uint8_t ids[3];                     /* iManufacturer, iProduct, iSerialNumber */
    uint16_t vid, pid, total;
    uint8_t stage[512];                 /* the host link's bytes, waiting to go OUT */
    int staged;
} uh;

/* The toolhead's number, 0-3: KILN_U1_UNIT natively, -name e<n> in the browser */
static int u1_unit(void)
{
    const char *unit = getenv("KILN_U1_UNIT");
    if (unit) {
        return atoi(unit) & 3;
    }
    if (qemu_name && qemu_name[0] == 'e' && qemu_name[1] >= '0' && qemu_name[1] <= '3') {
        return qemu_name[1] - '0';
    }
    return 0;
}

static const char *usb_port(void)
{
    /* the SoC's hub ports, as printer.cfg's by-path names have them */
    static const char *ports[4] = { "1-1.3", "1-1.4", "1-1.2", "1-1.1" };
    return ports[u1_unit()];
}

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

/* The oldest packet once all its data is read (or the status read again) */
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
    timer_mod_anticipate_ns(otg.timer, qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL) + ns);
}

static bool otg_rx_push(int ep, int pktsts, const uint8_t *data, int len)
{
    if (otg.rx_n == OTG_RXQ) {
        return false;
    }
    OtgRx *r = &otg.rx[(otg.rx_head + otg.rx_n) % OTG_RXQ];
    r->sts = ep | (len << 4) | (pktsts << 17);
    if (len) {
        memcpy(r->data, data, len);
    }
    r->words = (len + 3) / 4;
    r->pos = 0;
    otg.rx_n++;
    return true;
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
        qemu_log("kiln-u1: usb %s: USB disconnect\n", usb_port());
    }
    uh.phase = UH_OFF;
    uh.configured = false;
    uh.staged = 0;
    if (otg.timer) {
        timer_del(otg.timer);
        otg_update();
    }
}

/* An IN packet the host took: the endpoint's transfer done */
static void otg_in_done(int ep, int n)
{
    OtgIn *e = &otg.in[ep];
    n = MIN((n + 3) & ~3, e->len);      /* the FIFO holds whole words: the last one's padding too */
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
    return (c & EP_EPENA) && !(c & EP_NAKSTS) && !(c & EP_STALL);
}

/* An OUT packet into the Rx FIFO: the endpoint's transfer done */
static bool otg_out_packet(int ep, const uint8_t *data, int len)
{
    if (otg.rx_n > OTG_RXQ - 2) {
        return false;
    }
    otg_rx_push(ep, PK_OUT, data, len);
    otg_rx_push(ep, PK_OUT_DONE, NULL, 0);
    otg.out[ep].ctl &= ~EP_EPENA;
    otg.out[ep].tsiz = 0;
    return true;
}

static void usb_setup(uint8_t type, uint8_t request, uint16_t value, uint16_t index,
                      uint16_t length)
{
    uint8_t *s = uh.setup;
    s[0] = type, s[1] = request;
    stw_le_p(s + 2, value);
    stw_le_p(s + 4, index);
    stw_le_p(s + 6, length);
    /* a SETUP clears EP0's stall and goes in whatever the endpoint's state */
    otg.in[0].ctl &= ~EP_STALL;
    otg.out[0].ctl &= ~EP_STALL;
    otg_rx_push(0, PK_SETUP, s, 8);
    otg_rx_push(0, PK_SETUP_DONE, NULL, 0);
    uh.got = 0;
    uh.want = length;
    uh.phase = !length ? UH_STATUS_IN : (type & 0x80) ? UH_DATA_IN : UH_DATA_OUT;
}

static void usb_string(const char *what, int len)
{
    char s[64];
    int n = 0;
    for (int i = 2; i + 1 < len && n < (int)sizeof(s) - 1; i += 2) {
        s[n++] = uh.buf[i] >= 0x20 && uh.buf[i] < 0x7f ? uh.buf[i] : '?';
    }
    s[n] = 0;
    qemu_log("kiln-u1: usb %s: %s: %s\n", usb_port(), what, s);
}

/* Linux's enumeration and cdc_acm's open, one request at a time */
static void usb_request(void)
{
    int addr = 2 + (usb_port()[4] - '0');
    switch (uh.req) {
    case 0: usb_setup(0x80, 6, 0x0100, 0, 64); break;            /* GET_DESCRIPTOR device */
    case 1: usb_setup(0x00, 5, addr, 0, 0); break;               /* SET_ADDRESS */
    case 2: usb_setup(0x80, 6, 0x0100, 0, 18); break;
    case 3: usb_setup(0x80, 6, 0x0200, 0, 9); break;             /* configuration */
    case 4: usb_setup(0x80, 6, 0x0200, 0, MIN(uh.total, 255)); break;
    case 5: usb_setup(0x80, 6, 0x0300, 0, 255); break;           /* string 0: languages */
    case 6: case 7: case 8:                                      /* product, maker, serial */
        if (!uh.ids[uh.req - 6]) {
            uh.req++;
            usb_request();
            return;
        }
        usb_setup(0x80, 6, 0x0300 | uh.ids[uh.req - 6], 0x0409, 255);
        break;
    case 9: usb_setup(0x00, 9, 1, 0, 0); break;                  /* SET_CONFIGURATION 1 */
    case 10: usb_setup(0x21, 0x22, 3, 0, 0); break;              /* SET_CONTROL_LINE_STATE DTR RTS */
    case 11: usb_setup(0x21, 0x20, 0, 0, 7); break;              /* SET_LINE_CODING */
    default:
        uh.phase = UH_READY;
        uh.configured = true;
        if (!KB) {                      /* the chardev waited on the USART till now */
            qemu_chr_fe_accept_input(&usart_chr);
        }
        qemu_log("kiln-u1: usb %s: cdc_acm %s:1.0: ttyACM: USB ACM device\n",
                 usb_port(), usb_port());
        return;
    }
}

static void usb_request_done(bool ok)
{
    if (!ok) {
        qemu_log("kiln-u1: usb %s: request %02x %02x stalled\n", usb_port(),
                 uh.setup[0], uh.setup[1]);
        if (uh.req < 9 && uh.req != 5) {   /* no device without its descriptors */
            uh.phase = UH_SETTLE;
            uh.req = 0;
            usb_kick(100 * SCALE_MS);
            return;
        }
    } else if (uh.req == 1) {
        qemu_log("kiln-u1: usb %s: new full-speed USB device number %d using xhci-hcd\n",
                 usb_port(), (otg.dcfg >> 4) & 0x7f);
    } else if (uh.req == 2 && uh.got >= 17) {
        uh.vid = lduw_le_p(uh.buf + 8);
        uh.pid = lduw_le_p(uh.buf + 10);
        uh.ids[0] = uh.buf[15], uh.ids[1] = uh.buf[14], uh.ids[2] = uh.buf[16];
        qemu_log("kiln-u1: usb %s: New USB device found, idVendor=%04x, idProduct=%04x\n",
                 usb_port(), uh.vid, uh.pid);
    } else if (uh.req == 3 && uh.got >= 4) {
        uh.total = lduw_le_p(uh.buf + 2);
    } else if (uh.req >= 6 && uh.req <= 8) {
        static const char *what[3] = { "Product", "Manufacturer", "SerialNumber" };
        usb_string(what[uh.req - 6], MIN(uh.got, uh.buf[0]));
    }
    uh.req++;
    usb_request();
}

/* The host's turn: whatever the bus can do now */
static void usb_host_step(void *opaque)
{
    bool pullup = (otg.gccfg & (1u << 16)) && !(otg.dctl & 2);
    if (uh.phase == UH_OFF) {
        if (pullup) {
            /* attach: the hub sees D+ up, resets the port, full speed */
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
        qemu_log("kiln-u1: usb %s: USB disconnect\n", usb_port());
        uh.phase = UH_OFF;
        uh.configured = false;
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
            next = USB_STEP_NS;
        } else if ((n = otg_in_ready(0)) >= 0) {
            int take = MIN(n, (int)sizeof(uh.buf) - uh.got);
            memcpy(uh.buf + uh.got, otg.in[0].fifo, MAX(take, 0));
            uh.got += MAX(take, 0);
            otg_in_done(0, n);
            if (n < EP0_SIZE || uh.got >= uh.want) {
                uh.phase = UH_STATUS_OUT;
            }
            next = USB_STEP_NS + n * USB_BYTE_NS;
        }
        break;
    case UH_STATUS_OUT:
        /* the status stage: a zero-length OUT (Klipper takes it or not) */
        if (otg_out_ready(0)) {
            otg_out_packet(0, NULL, 0);
        }
        usb_request_done(true);
        next = USB_STEP_NS;
        break;
    case UH_DATA_OUT:
        if (otg_out_ready(0)) {
            uint8_t coding[7] = { 0x90, 0xd0, 0x03, 0x00, 0, 0, 8 };   /* 250000 8N1 */
            otg_out_packet(0, coding, MIN(uh.want, 7));
            uh.phase = UH_STATUS_IN;
            next = USB_STEP_NS + 7 * USB_BYTE_NS;
        }
        break;
    case UH_STATUS_IN:
        if (otg.in[0].ctl & EP_STALL) {
            usb_request_done(false);
            next = USB_STEP_NS;
        } else if ((n = otg_in_ready(0)) >= 0) {
            otg_in_done(0, n);
            usb_request_done(true);
            next = USB_STEP_NS;
        }
        break;
    case UH_READY:
        if ((n = otg_in_ready(EP_BULK_IN)) >= 0) {
            for (int i = 0; i < n; i++) {
                if (!kiln_serial_tx(otg.in[EP_BULK_IN].fifo[i])) {
                    qemu_chr_fe_write_all(&usart_chr, otg.in[EP_BULK_IN].fifo, n);
                    break;
                }
            }
            otg_in_done(EP_BULK_IN, n);
            next = USB_STEP_NS + n * USB_BYTE_NS;
        }
        if ((n = otg_in_ready(EP_ACM)) >= 0) {
            otg_in_done(EP_ACM, n);    /* serial state notifications: cdc_acm reads them */
        }
        uh.staged += kiln_serial_rx_take(uh.stage + uh.staged, sizeof(uh.stage) - uh.staged);
        if (uh.staged && otg_out_ready(EP_BULK_OUT) && (otg.out[EP_BULK_OUT].ctl & EP_USBAEP)) {
            n = MIN(uh.staged, 64);
            if (otg_out_packet(EP_BULK_OUT, uh.stage, n)) {
                memmove(uh.stage, uh.stage + n, uh.staged - n);
                uh.staged -= n;
                next = MAX(next, USB_STEP_NS + n * USB_BYTE_NS);
                if (!KB) {
                    qemu_chr_fe_accept_input(&usart_chr);
                }
            }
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
    if (off >= 0x1000) {                /* the Rx FIFO, whichever endpoint's window */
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
    case 0x000: return otg.gotgctl | (1u << 16) | (1u << 19);   /* CIDSTS B, BSVLD */
    case 0x008: return otg.gahbcfg;
    case 0x00c: return otg.gusbcfg;
    case 0x010: return 1u << 31;        /* AHBIDL; the flushes are done at once */
    case 0x014: return otg_gintsts();
    case 0x018: return otg.gintmsk;
    case 0x01c: case 0x020:             /* GRXSTSR, GRXSTSP */
        if (otg.rx_popped) {
            otg_rx_drop();              /* its data left unread */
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
    case 0x03c: return 0x00001100;      /* CID */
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
    if (c & EP_EPDIS) {                 /* disabled at once */
        c &= ~(EP_EPDIS | EP_EPENA);
    }
    if (ep0) {
        c |= EP_USBAEP;
    }
    return c;
}

static void otg_write(void *opaque, hwaddr off, uint64_t val, unsigned size)
{
    if (off >= 0x1000 && off < 0x1000 + 0x1000 * OTG_EPS) {   /* a Tx FIFO */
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
    case 0x010:                         /* GRSTCTL */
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

/* The host link's bytes in: over USB once the head is configured, else the USART */
static int link_can_receive(void *opaque)
{
    if (uh.configured) {
        return sizeof(uh.stage) - uh.staged;
    }
    return usart_can_receive(opaque);
}

static void link_receive(void *opaque, const uint8_t *buf, int size)
{
    if (!uh.configured) {
        usart_receive(opaque, buf, size);
        return;
    }
    int n = MIN(size, (int)sizeof(uh.stage) - uh.staged);
    memcpy(uh.stage + uh.staged, buf, n);
    uh.staged += n;
    usb_kick(USB_STEP_NS);
}

static int link_bridge_can_receive(void)
{
    return link_can_receive(NULL) > 0;
}

static void link_bridge_receive(uint8_t ch)
{
    link_receive(NULL, &ch, 1);
}

static void otg_init(MemoryRegion *sys, DeviceState *nvic)
{
    otg.timer = timer_new_ns(QEMU_CLOCK_VIRTUAL, usb_host_step, NULL);
    otg.irq = qdev_get_gpio_in(nvic, OTG_IRQ);
    memory_region_init_io(&otg.mr, NULL, &otg_ops, NULL, "u1.otgfs", OTG_SIZE);
    memory_region_add_subregion_overlap(sys, OTG_BASE, &otg.mr, 1);
    otg_reset();
}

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
/*
 * The top cover (Snapmaker's "purifier", its [purifier] section): the
 * main board senses it on PA7 (power_det_pin, present below 0.88 of
 * 3.3 V). The page puts it on or takes it off (IN_VALUE unit 3 index 0);
 * it stays over a reset, as the cover stays on the printer.
 */
#define HAT_DET_PORT  0
#define HAT_DET_PIN   7
#define HAT_DET_LEVEL 1490      /* 1.2 V: its divider with the cover on */
static bool hat_present;

/*
 * The heaters: a heater in a block (C1) that loses heat to the air (L)
 * and warms the thermistor (C2) through G, as kiln_flsun.c's. The main
 * board has the bed (PE9, thermistor PC2), the toolhead its hotend (PB5,
 * thermistor PA2); NTC 100k beta 3950 to 3.3 V through 4.7k. The figures
 * are the T1's, but the hotend's power and loss: Snapmaker's config holds
 * a docked head at half power (idle_hold_max_power: 0.5) and heats it to
 * print temperature there, so half power must hold well above 205 C
 * (70 W, 0.16 W/K: about 244 C; the T1's 60 W, 0.189 W/K stopped near
 * 190 C and klippy's verify_heater shut the printer down). The cavity
 * sensor (PC0) follows the bed a tenth of the way above the room.
 */
#define AMBIENT_C 25.0
typedef struct {
    int heater_port, heater_pin, sensor_port, sensor_pin;
    double power, c_block, c_sensor, g, loss;
    double block, temp;
    int64_t t_last;
} Heater;
static Heater heater;           /* this board's: the bed or the hotend */
static const Heater bed_heater = { 4, 9, 2, 2, 300.0, 600.0, 60.0, 20.0, 2.4 };
static const Heater hotend_heater = { 1, 5, 0, 2, 70.0, 5.33, 2.43, 0.526, 0.16 };
#define CAVITY_PORT 2
#define CAVITY_PIN  0

static bool heater_on(Heater *h)
{
    return pin_mode(h->heater_port, h->heater_pin) == 1
        && ((gpio[h->heater_port].odr >> h->heater_pin) & 1);
}

static void heaters_advance(void)
{
    Heater *h = &heater;
    int64_t now = qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL);
    if (!h->power || now <= h->t_last) {
        return;
    }
    double dt = (now - h->t_last) * 1e-9;
    double p = heater_on(h) ? h->power : 0.0;
    int n = MAX(1, (int)ceil(dt / 0.05));
    double h1 = dt / n;
    for (int i = 0; i < n; i++) {
        double flow = h->g * (h->block - h->temp);
        h->block += h1 * (p - flow - h->loss * (h->block - AMBIENT_C)) / h->c_block;
        h->temp += h1 * flow / h->c_sensor;
    }
    h->t_last = now;
}

static uint32_t ntc_level(double temp)
{
    double r = 100000.0 * exp(3950.0 * (1.0 / (temp + 273.15) - 1.0 / 298.15));
    double v = r / (r + 4700.0);
    return (uint32_t)lround(CLAMP(v, 0.0, 1.0) * 4095.0);
}

static void heaters_init(const Heater *h)
{
    heater = *h;
    heater.block = heater.temp = AMBIENT_C;
    heater.t_last = qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL);
}

static uint32_t analog_now(int port, int pin)
{
    if (heater.power && port == heater.sensor_port && pin == heater.sensor_pin) {
        heaters_advance();
        return ntc_level(heater.temp);
    }
    if (board == &board_main && port == CAVITY_PORT && pin == CAVITY_PIN) {
        heaters_advance();
        return ntc_level(AMBIENT_C + (heater.block - AMBIENT_C) * 0.1);
    }
    if (board == &board_main && port == HAT_DET_PORT && pin == HAT_DET_PIN) {
        return hat_present ? HAT_DET_LEVEL : ANALOG_IDLE;
    }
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
    uint32_t mscnt = t->reg[0x6a];     /* the motor stays where it is */
    memset(t->reg, 0, sizeof(t->reg));
    t->reg[0x6a] = mscnt;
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
        if ((t->in[0] & 0x80) && a != 0x04 && a != 0x50 && a != 0x51 && a != 0x6a) {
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
    uint32_t mscnt = t->reg[0x6a];     /* the motor stays where it is */
    memset(t->reg, 0, sizeof(t->reg));
    t->reg[0x6a] = mscnt;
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
        if (addr != 0x06 && addr != 0x02 && addr != 0x6a) {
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
 * The main board's motion: CoreXY and the bed
 *
 * Positions are kept as Klipper counts them (stepper_x is the motor
 * Klipper calls A: x + y; stepper_y is B: x - y; Z is the bed's height
 * in mm), so the "forward" level of each dir pin is the one Klipper
 * drives for a positive move (lava/printer.cfg: dir_pin !PC12, PB3, PE8).
 * A step edge (rising; both with DEDGE) with the drivers enabled (PB2
 * low) and the driver's TOFF set moves its motor one microstep of the
 * driver's MRES (200 full steps a turn). The head can't pass the frame's
 * walls, nor the bed its bottom (Z 275). A step past one stretches the
 * belt (it still counts, up to COMPLIANCE) and that motor's driver senses
 * the stall, as sensorless homing uses it; a step past that slips (the
 * belt skips, the motor stays put). Without the stretch every touch of a
 * wall lost the steps klippy takes to stop, each next touch triggered
 * that much later, and Snapmaker's homing (three touches within 0.01 mm)
 * never passed. Motor A alone moves the
 * head along x = y, B alone along x = -y (Snapmaker's
 * homing_precise_corexy runs each motor alone into the corner), both
 * together along an axis. A's (stepper_x's) and B's (stepper_y's) DIAG0
 * lines are active low (^!PC10, ^!PC14), Z's DIAG high (^PC15).
 ****************************************************************/

#define X_MIN_WALL   0.0
#define X_MAX_WALL   274.0      /* position_max 271 */
#define Y_MIN_WALL   0.0
#define Y_MAX_WALL   338.0      /* position_max 335 */
#define Z_BOTTOM     275.0
#define Z_TOP        -1.0       /* the bed pressed into the nozzle */
#define WALL_EPS     1e-6
#define COMPLIANCE   0.5        /* mm the belt (or the bed's frame) gives */

/*
 * The bed's surface, where Z 0 is the build plate's top: the plate (a
 * spring steel PEI sheet) lies on the heated bed, which has a round hole
 * near its back left corner for the tools' XYZ offset calibration
 * (lava/xyz_offset_calibration.cfg: XYZ_OFFSET_CALIBRATE probes the hole's
 * floor at (13, 233.5), then its wall in +-Y from 6 mm out and fits a
 * circle; _DETECT_PLATE takes the plate for gone when the hole reads more
 * than 1.1 mm under the bed next to it). The page takes the plate off or
 * puts it back (IN_VALUE unit 3 index 1); it stays over a reset. The
 * plate's thickness and the hole's size are guesses that fit those
 * macros, not measured.
 */
#define PLATE_T      1.0        /* mm: the plate */
#define HOLE_X       13.0
#define HOLE_Y       234.5
#define HOLE_R       7.5
#define HOLE_D       2.0        /* mm: its floor under the bed's top */
static bool plate_off;

/* The surface's height under (x, y) (mm, the plate's top 0) */
static double bed_surface(double x, double y)
{
    if (!plate_off) {
        return 0.0;
    }
    return hypot(x - HOLE_X, y - HOLE_Y) < HOLE_R ? -PLATE_T - HOLE_D : -PLATE_T;
}

/* How far a point at the nozzle (x, y, z over the plate's top) is from the
 * nearest metal under it (mm): the plate's top, or with the plate off the
 * bed's, the hole's floor, its wall or its rim */
static double bed_gap(double x, double y, double z)
{
    if (!plate_off) {
        return z;
    }
    double r = hypot(x - HOLE_X, y - HOLE_Y), top = z + PLATE_T;
    if (r >= HOLE_R) {
        return top;
    }
    double floor_gap = top + HOLE_D, side = HOLE_R - r;
    double edge = top > 0 ? hypot(side, top) : side;
    return MIN(floor_gap, edge);
}

typedef struct {
    char name;
    int step_port, step_pin, dir_port, dir_pin;
    int fwd_level;              /* the dir level of a positive move */
    double rotation_distance;   /* mm a motor turn (Z: through 3:1) */
    double pos;                 /* mm, as Klipper counts the stepper */
    uint64_t steps;
} U1Axis;

enum { MOT_A, MOT_B, MOT_Z, MOTORS };
static U1Axis motors[MOTORS] = {
    { 'a', 2, 11, 2, 12, 0, 40.0 },         /* stepper_x: PC11, !PC12 */
    { 'b', 3, 2, 1, 3, 1, 40.0 },           /* stepper_y: PD2, PB3 */
    { 'z', 4, 7, 4, 8, 1, 8.0 / 3.0 },      /* stepper_z: PE7, PE8 */
};
#define EN_PORT 1
#define EN_PIN  2               /* !PB2, all three */
static uint32_t step_pins[NPORTS];
static bool stalled[MOTORS];
static QEMUTimer *motion_timer;

static double head_x(void)
{
    return (motors[MOT_A].pos + motors[MOT_B].pos) / 2;
}

static double head_y(void)
{
    return (motors[MOT_A].pos - motors[MOT_B].pos) / 2;
}

/* A driver's step settings: microsteps, step on both edges, on */
static void motor_driver(int m, unsigned *usteps, bool *dedge, bool *on)
{
    uint32_t chop = m == MOT_Z ? tmcu.reg[0x6c]
        : (m == MOT_A ? tmc_x.reg[0x6c] : tmc_y.reg[0x6c]);
    unsigned mres = (chop >> 24) & 0xf;
    *usteps = 256 >> MIN(mres, 8u);
    if (m == MOT_Z && !((tmcu.reg[0x00] >> 7) & 1)) {
        *usteps = 8;            /* no mstep_reg_select: the MS pins */
    }
    *dedge = (chop >> 29) & 1;
    *on = (chop & 0xf) != 0;
}

static void docks_update(void);

static void motion_inputs(void)
{
    docks_update();
    gpio_set_input(2, 10, !stalled[MOT_A]); /* PC10, active low */
    gpio_set_input(2, 14, !stalled[MOT_B]); /* PC14, active low */
    gpio_set_input(2, 15, stalled[MOT_Z]);  /* PC15, active high */
}

/* Whether the head (or the bed) may be at a motor position: inside the
 * walls, or `give` (mm) past them */
static bool motion_allowed(int m, double pos, double give)
{
    double e = WALL_EPS + give;
    if (m == MOT_Z) {
        return pos <= Z_BOTTOM + e
            && pos >= bed_surface(head_x(), head_y()) + Z_TOP - e;
    }
    double a = m == MOT_A ? pos : motors[MOT_A].pos;
    double b = m == MOT_B ? pos : motors[MOT_B].pos;
    double x = (a + b) / 2, y = (a - b) / 2;
    return x >= X_MIN_WALL - e && x <= X_MAX_WALL + e
        && y >= Y_MIN_WALL - e && y <= Y_MAX_WALL + e;
}

static void motion_steps(int port, uint32_t old_odr)
{
    uint32_t changed = old_odr ^ gpio[port].odr;
    if (!(changed & step_pins[port])) {
        return;
    }
    bool moved = false;
    bool enabled = !pin_level(EN_PORT, EN_PIN);
    for (int m = 0; m < MOTORS; m++) {
        U1Axis *a = &motors[m];
        if (a->step_port != port || !((changed >> a->step_pin) & 1)
            || pin_mode(port, a->step_pin) != 1) {
            continue;
        }
        unsigned usteps;
        bool dedge, on;
        motor_driver(m, &usteps, &dedge, &on);
        bool rising = (gpio[port].odr >> a->step_pin) & 1;
        if ((!rising && !dedge) || !enabled || !on) {
            continue;
        }
        double mm = a->rotation_distance / (200.0 * usteps);
        int dir = pin_level(a->dir_port, a->dir_pin);
        double to = a->pos + (dir == a->fwd_level ? mm : -mm);
        bool stall = !motion_allowed(m, to, 0.);
        if (stall != stalled[m]) {
            qemu_log("kiln-u1: motor %c %s at x %.4f y %.4f z %.4f\n", a->name,
                     stall ? "stalls" : "runs", head_x(), head_y(), motors[MOT_Z].pos);
            stalled[m] = stall;
            moved = true;
        }
        if (!motion_allowed(m, to, COMPLIANCE)) {
            continue;           /* the belt skips: the motor stays put */
        }
        a->pos = to;
        a->steps++;
        moved = true;
        /* MSCNT, the driver's place in the sine table: up with the dir
         * pin high (Klipper checks it against its step count) */
        uint32_t *mscnt = m == MOT_Z ? &tmcu.reg[0x6a]
            : (m == MOT_A ? &tmc_x.reg[0x6a] : &tmc_y.reg[0x6a]);
        *mscnt = (*mscnt + (dir ? 1 : -1) * (int)(256 / usteps)) & 1023;
    }
    if (moved) {
        motion_inputs();
        /* the page's 3D view: the head and the bed (mm) in the bridge */
        kiln_publish_angle(0, head_x());
        kiln_publish_angle(1, head_y());
        kiln_publish_angle(2, motors[MOT_Z].pos);
    }
}

/* Once a second, when anything moved: where the head and the bed are */
static void motion_report(void *opaque)
{
    static uint64_t logged[MOTORS];
    bool moved = false;
    for (int m = 0; m < MOTORS; m++) {
        moved |= motors[m].steps != logged[m];
        logged[m] = motors[m].steps;
    }
    if (moved) {
        qemu_log("kiln-u1: at x %.4f y %.4f z %.4f (a %.4f b %.4f)\n",
                 head_x(), head_y(), motors[MOT_Z].pos,
                 motors[MOT_A].pos, motors[MOT_B].pos);
    }
    /* where the head and the bed are from power on, before a move */
    kiln_publish_angle(0, head_x());
    kiln_publish_angle(1, head_y());
    kiln_publish_angle(2, motors[MOT_Z].pos);
    fans_advance();
    timer_mod(motion_timer, qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL) + NANOSECONDS_PER_SECOND);
}

/* Power on: the head mid-bed, the bed 75 mm above its bottom. They keep
 * their places over a reset, as on the printer. */
static void motion_init(void)
{
    double x = 135.0, y = 160.0;
    motors[MOT_A].pos = x + y;
    motors[MOT_B].pos = x - y;
    motors[MOT_Z].pos = Z_BOTTOM - 75.0;
    for (int m = 0; m < MOTORS; m++) {
        step_pins[motors[m].step_port] |= 1u << motors[m].step_pin;
        quiet_pins[motors[m].step_port] |= 1u << motors[m].step_pin;
    }
    memset(stalled, 0, sizeof(stalled));
    motion_timer = timer_new_ns(QEMU_CLOCK_VIRTUAL, motion_report, NULL);
    timer_mod(motion_timer, qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL) + NANOSECONDS_PER_SECOND);
}

/****************************************************************
 * The four docks (the tool changer)
 *
 * Each head sits in its dock at the back (lava/printer.cfg
 * xy_park_position, y 332.2) or rides the carriage. Snapmaker's pick:
 * into the dock's row at the head's x, then horizontal_move_x (10 mm)
 * toward extruder_grab_dir latches the head to the carriage, 1.5 mm back,
 * out of the row. Its park: in latched, back to the dock's x (unlatched),
 * out. So in the row, the carriage's offset from the dock toward the grab
 * side says latched (past half the move) or not, and leaving the row
 * takes the head along only when latched.
 *
 * The sensors (analog halls, buttons in Klipper's park_detector): the
 * dock's park sensor on the main board (PB0, PC4, PC5, PB1: low with the
 * head in the dock), and on the head its active sensor (PB1: latched to
 * the carriage) and grab_valid (PA3: riding the carriage, out of the
 * dock). The head's two go to the host as EV_TOOL events (unit: the head,
 * value: bit 0 active, bit 1 grab_valid), which hands them to that
 * head's board as analog inputs (server/u1 relay, the page's world).
 ****************************************************************/

#define EV_TOOL       10
#define EV_GAP        11        /* unit: the head, value: the gap (um) */
#define GAP_NONE_UM   100000
#define GAP_STEP_UM   5
#define HEADS         4
#define DOCK_Y        332.2
#define DOCK_ROW      2.0       /* in the row: y within this of DOCK_Y */
#define DOCK_REACH    13.0      /* the dock's x reach, each side */
#define GRAB_MOVE     10.0      /* horizontal_move_x */
#define LEVEL_PRESSED 0         /* a hall at its magnet: 0 ohm */

typedef struct {
    double x;                   /* the dock's x */
    int grab_dir;               /* +1: the grab moves toward +x */
    int park_port, park_pin;    /* the dock's sensor on the main board */
    bool carried;               /* riding the carriage */
    bool latched;               /* latched to the carriage (in the row) */
    uint32_t sent;              /* the head's sensors as last published */
    int32_t gap_sent;
} Dock;
static Dock docks[HEADS] = {
    { 35.0, +1, 1, 0 },
    { 102.7, -1, 2, 4 },
    { 170.2, -1, 2, 5 },
    { 237.7, -1, 1, 1 },
};

static bool dock_in_row(int i, double x, double y)
{
    return y >= DOCK_Y - DOCK_ROW && fabs(x - docks[i].x) <= DOCK_REACH;
}

static void docks_update(void)
{
    double x = head_x(), y = head_y();
    double under = bed_gap(x, y, motors[MOT_Z].pos);
    int riding = -1;
    for (int i = 0; i < HEADS; i++) {
        if (docks[i].carried) {
            riding = i;
        }
    }
    for (int i = 0; i < HEADS; i++) {
        Dock *d = &docks[i];
        bool row = dock_in_row(i, x, y);
        if (row && (riding < 0 || riding == i)) {
            bool latch = (x - d->x) * d->grab_dir >= GRAB_MOVE / 2;
            if (latch != d->latched) {
                qemu_log("kiln-u1: head %d %s at x %.3f y %.3f\n", i,
                         latch ? "latched" : "unlatched", x, y);
            }
            d->latched = latch;
        } else if (!row && d->latched != d->carried) {
            d->carried = d->latched;   /* out of the row: with the carriage or not */
            qemu_log("kiln-u1: head %d %s\n", i, d->carried ? "picked" : "parked");
        }
        bool in_dock = !d->carried || row;
        analog_level[d->park_port][d->park_pin] = in_dock ? LEVEL_PRESSED : ANALOG_IDLE;
        uint32_t v = (d->latched || d->carried ? 1 : 0) | (d->carried && !row ? 2 : 0);
        if (v != d->sent) {
            d->sent = v;
            kiln_event(EV_TOOL, i, 0, v);
        }
        /* the gap under its nozzle (um): from a picked head's nozzle to
         * the nearest metal of the bed (bed_gap); a parked head sees none */
        int32_t gap = d->carried && !row ? (int32_t)lround(MAX(under, 0.0) * 1000)
            : GAP_NONE_UM;
        if (abs(gap - d->gap_sent) >= GAP_STEP_UM || (gap != d->gap_sent && gap < 1000)) {
            d->gap_sent = gap;
            kiln_event(EV_GAP, i, 0, (uint32_t)gap);
        }
    }
}

/* At reset, the heads' sensors go out again (the host may be new) */
static void docks_reset(void)
{
    for (int i = 0; i < HEADS; i++) {
        docks[i].sent = ~0u;
        docks[i].gap_sent = INT32_MIN / 2;
    }
    docks_update();
}

/****************************************************************
 * The toolhead's inductance coil (Snapmaker's eddy-current Z probe,
 * src/stm32/inductance_coil.c, freq_cal_mode 1): TMR2 counts the coil's
 * oscillation on PA0, 200 at a time (its PR); each overflow makes TMR5
 * (counting the core clock, reset by TMR2's trigger) capture the ticks it
 * took into C1DT and raise its interrupt. The coil's frequency rises as
 * the bed nears: 1.45 MHz far off, + 20 kHz e^(-gap / 0.1 mm), so
 * Klipper's 300 Hz trigger falls ~0.4 mm over the bed. The gap comes
 * from the main board through the host (IN_VALUE unit 0 index 0, um).
 ****************************************************************/

#define TMR2_BASE   0x40000000
#define TMR5_BASE   0x40000c00
#define TMR5_IRQ    50
#define COIL_F0     1450000.0
#define COIL_RISE   20000.0
#define COIL_DECAY  0.1         /* mm */

static uint32_t t5[0x54 / 4];
static MemoryRegion tmr5_mr;
static QEMUTimer *coil_timer;
static qemu_irq tmr5_irq;
static double coil_gap = 100.0; /* mm: no bed in reach */

static double coil_freq(void)
{
    return COIL_F0 + COIL_RISE * exp(-MAX(coil_gap, 0.0) / COIL_DECAY);
}

static unsigned coil_pulses(void)
{
    uint32_t pr = store_get(TMR2_BASE + 0x2c);
    return pr ? pr + 1 : 200;
}

static void tmr5_update_irq(void)
{
    qemu_set_irq(tmr5_irq, (t5[0x0c / 4] & t5[0x10 / 4] & 0x3) != 0);
}

static void coil_arm(void)
{
    bool run = (t5[0x00 / 4] & 1) && (t5[0x0c / 4] & 2);
    if (!run) {
        timer_del(coil_timer);
        return;
    }
    if (!timer_pending(coil_timer)) {
        int64_t ns = (int64_t)(coil_pulses() / coil_freq() * 1e9);
        timer_mod(coil_timer, qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL) + ns);
    }
}

static void coil_fire(void *opaque)
{
    t5[0x34 / 4] = (uint32_t)lround((double)cpu_hz * coil_pulses() / coil_freq());
    t5[0x10 / 4] |= 2;          /* C1IF */
    tmr5_update_irq();
    coil_arm();
}

static uint64_t tmr5_read(void *opaque, hwaddr off, unsigned size)
{
    return off < sizeof(t5) ? t5[off / 4] : 0;
}

static void tmr5_write(void *opaque, hwaddr off, uint64_t val, unsigned size)
{
    if (off >= sizeof(t5)) {
        return;
    }
    if (off == 0x10) {
        t5[off / 4] &= val;     /* ISTS: write 0 to clear */
    } else {
        t5[off / 4] = val;
    }
    tmr5_update_irq();
    coil_arm();
}

static const MemoryRegionOps tmr5_ops = {
    .read = tmr5_read,
    .write = tmr5_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .valid = { .min_access_size = 1, .max_access_size = 4 },
};

static void coil_reset(void)
{
    memset(t5, 0, sizeof(t5));
    if (coil_timer) {
        timer_del(coil_timer);
    }
}

static void feeder_host(int unit, int index, uint32_t value);

static void host_value(int unit, int index, uint32_t value)
{
    if (board == &board_head && unit == 0 && index == 0) {
        coil_gap = (int32_t)value / 1000.0;
    } else if (board == &board_main && unit == 3 && index == 0) {
        if (hat_present != !!value) {
            qemu_log("kiln-u1: top cover %s\n", value ? "on" : "off");
        }
        hat_present = !!value;
    } else if (board == &board_main && unit == 3 && index == 1) {
        if (plate_off != !value) {
            qemu_log("kiln-u1: build plate %s\n", value ? "on" : "off");
            plate_off = !value;
            docks_update();
        }
    } else if (board == &board_main) {
        feeder_host(unit, index, value);
    }
}

/****************************************************************
 * The toolhead's extruder and its filament motion sensor
 *
 * The extruder (step PA8, dir PA9, enable !PB2; the head's TMC2209 sets
 * the microsteps; rotation_distance 4.95, 200 full steps a turn) moves the
 * filament. Snapmaker's "filament_motion_sensor" on PA1 is a presence
 * switch read as an analog button (0-1504 ohm = filament there) with a
 * runout timer behind it: it stays pressed while filament is loaded.
 * Filament is always loaded for now; the counted travel is for runout
 * and the feeders later.
 ****************************************************************/

#define EXT_STEP_PORT 0
#define EXT_STEP_PIN  8
#define EXT_DIR_PORT  0
#define EXT_DIR_PIN   9
#define EXT_EN_PORT   1
#define EXT_EN_PIN    2
#define EXT_MM_TURN   4.95
#define FIL_SW_PORT   0
#define FIL_SW_PIN    1

#define EV_FILAMENT   12        /* unit: the lane, value: bit 0 at the head's switch */
#define EV_EXTRUDE    13        /* from a head: filament its extruder moved (um, int32) */

static double filament_mm;      /* moved through the extruder */
static double filament_unsent;  /* not yet in an EV_EXTRUDE */
static uint64_t ext_steps;
static long filament_logged;
static bool filament_loaded = true;

static void filament_switch_update(void)
{
    analog_level[FIL_SW_PORT][FIL_SW_PIN] = filament_loaded ? LEVEL_PRESSED : ANALOG_IDLE;
}

static void head_steps(int port, uint32_t old_odr)
{
    uint32_t changed = old_odr ^ gpio[port].odr;
    if (port != EXT_STEP_PORT || !((changed >> EXT_STEP_PIN) & 1)
        || pin_mode(port, EXT_STEP_PIN) != 1) {
        return;
    }
    uint32_t chop = tmcu.reg[0x6c];
    unsigned usteps = (tmcu.reg[0x00] >> 7) & 1 ? 256 >> MIN((chop >> 24) & 0xf, 8u) : 8;
    bool dedge = (chop >> 29) & 1, on = (chop & 0xf) != 0;
    bool rising = (gpio[port].odr >> EXT_STEP_PIN) & 1;
    if ((!rising && !dedge) || pin_level(EXT_EN_PORT, EXT_EN_PIN) || !on) {
        return;
    }
    int dir = pin_level(EXT_DIR_PORT, EXT_DIR_PIN);
    double mm = (dir ? 1 : -1) * EXT_MM_TURN / (200.0 * usteps);
    filament_mm += mm;
    kiln_publish_angle(0, filament_mm);  /* mm, for the page's 3D view */
    filament_unsent += mm;
    if (fabs(filament_unsent) >= 0.05) {
        long um = lround(filament_unsent * 1000);
        kiln_event(EV_EXTRUDE, 0, 0, (uint32_t)(int32_t)um);
        filament_unsent -= um / 1000.0;
    }
    ext_steps++;
    tmcu.reg[0x6a] = (tmcu.reg[0x6a] + (dir ? 1 : -1) * (int)(256 / usteps)) & 1023;
    long tens = lround(floor(filament_mm / 10.0));
    if (tens != filament_logged) {
        filament_logged = tens;
        qemu_log("kiln-u1: filament %.1f mm (%" PRIu64 " steps, 1/%u, dir %d)\n",
                 filament_mm, ext_steps, usteps, dir);
    }
}

/****************************************************************
 * The feeders (main board)
 *
 * Two feeders, left and right, each with two lanes. One DC motor per
 * feeder drives a swing gear: turning one way (PWM on its A pin) it
 * feeds lane 1, the other way (B pin) lane 2. A hall tachometer counts
 * the motor's turns (one pulse a turn); two wheels on each lane count
 * the filament going by (6 pulses a turn of 31.4 mm); an analog port
 * sensor sees the filament in the lane's inlet, and reads high when the
 * module is not there at all. Klipper's counter counts both edges.
 *
 * Each lane's filament is its tip, in mm from the port: the head's
 * filament switch at PATH_SWITCH, the extruder's gears at PATH_GEARS.
 * The motor pushes the tip up to the gears; past them, only the head's
 * extruder moves it (its EV_EXTRUDE records, through the host), and what
 * goes past the nozzle melts (the tip stays there, the wheels turn). The
 * tip at the switch goes to the head as EV_FILAMENT.
 *
 * A lane's filament also has a tail once its spool runs out: the end
 * goes past the port sensor, then the switch, then the gears, and when
 * it goes past the nozzle the lane is empty.
 *
 * The host loads lanes with IN_VALUE unit 2 (index the lane; value 0
 * none, 1 put in at the port, 2 loaded to the nozzle, 3 the spool runs
 * out: its end at the port now) and moves them with unit 1 (index the
 * head, value the um its extruder moved).
 * Lanes are numbered by extruder: e0 is the left feeder's lane 2.
 ****************************************************************/

#define PATH_SWITCH   1000.0
#define PATH_GEARS    1002.0
#define PATH_NOZZLE   1060.0
#define FEED_RPM_MAX  5000.0
#define FEED_TAU      0.03      /* the motor's spin-up, s */
#define FEED_RATIO    33.0      /* motor turns per wheel turn */
#define WHEEL_MM      31.4159
#define WHEEL_EDGES   12.0
#define PORT_FILAMENT 205       /* 0.05 of full scale: filament there */
#define PORT_EMPTY    2048      /* 0.5: the module, no filament */

typedef struct {
    uint8_t adc_pin;            /* on port A */
    uint8_t wa_port, wa_pin, wb_port, wb_pin;
    uint8_t feeder, dir;        /* dir 1: the A pin, 2: the B pin */
    bool present;
    double tip;
    double tail;                /* the filament's end; NO_TAIL: on the spool */
    double wheel;               /* mm the wheels have turned, either way */
    int sent;
} Lane;

static Lane lanes[4] = {
    { 2, 3, 1, 3, 0, 0, 2 },    /* e0: left lane 2, PA2, wheels PD1 PD0 */
    { 3, 4, 5, 4, 6, 0, 1 },    /* e1: left lane 1, PA3, wheels PE5 PE6 */
    { 1, 3, 12, 3, 13, 1, 1 },  /* e2: right lane 1, PA1, wheels PD12 PD13 */
    { 0, 3, 9, 3, 8, 1, 2 },    /* e3: right lane 2, PA0, wheels PD9 PD8 */
};

typedef struct {
    uint8_t a_port, a_pin, b_port, b_pin, tach_port, tach_pin;
    double rpm;                 /* + feeding lane 1 */
    double turns;               /* either way, for the tachometer */
} Feeder;

static Feeder feeders[2] = {
    { 3, 7, 3, 6, 3, 15 },      /* left: PD7 PD6, tachometer PD15 */
    { 3, 5, 3, 4, 3, 14 },      /* right: PD5 PD4, tachometer PD14 */
};

static int64_t feed_t_last;

#define NO_TAIL (-1e9)

static bool lane_at(const Lane *ln, double where)
{
    return ln->present && ln->tip >= where && ln->tail < where;
}

static int out_level(int port, int pin)
{
    return pin_mode(port, pin) == 1 && ((gpio[port].odr >> pin) & 1);
}

static void lane_update(int l)
{
    Lane *ln = &lanes[l];
    analog_level[0][ln->adc_pin] = lane_at(ln, 0) ? PORT_FILAMENT : PORT_EMPTY;
    int at = lane_at(ln, PATH_SWITCH);
    if (at != ln->sent) {
        ln->sent = at;
        kiln_event(EV_FILAMENT, l, 0, at);
        qemu_log("kiln-u1: lane %d %s the switch (tip %.1f mm)\n", l,
                 at ? "at" : "clear of", ln->tip);
    }
}

static void lane_move(int l, double mm)
{
    Lane *ln = &lanes[l];
    if (mm == 0) {
        return;
    }
    ln->tip = MIN(ln->tip + mm, PATH_NOZZLE); /* past the nozzle it melts */
    if (ln->tail != NO_TAIL) {
        ln->tail += mm;
        if (ln->tail >= PATH_NOZZLE) {
            ln->present = false;    /* all of it gone */
            ln->tip = -1;
            ln->tail = NO_TAIL;
            qemu_log("kiln-u1: lane %d ran out\n", l);
        }
    }
    if (lane_at(ln, 0)) {
        ln->wheel += fabs(mm);      /* the wheels sit just past the port */
    }
    double edges = ln->wheel * WHEEL_EDGES / WHEEL_MM;
    gpio_set_input(ln->wa_port, ln->wa_pin, (long)floor(edges) & 1);
    gpio_set_input(ln->wb_port, ln->wb_pin, (long)floor(edges + 0.5) & 1);
    lane_update(l);
}

static void feeders_advance(void)
{
    if (board != &board_main) {
        return;
    }
    int64_t now = qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL);
    double dt = (now - feed_t_last) / 1e9;
    if (dt <= 0) {
        return;
    }
    feed_t_last = now;
    for (int f = 0; f < 2; f++) {
        Feeder *m = &feeders[f];
        int a = out_level(m->a_port, m->a_pin), b = out_level(m->b_port, m->b_pin);
        double target = a && !b ? FEED_RPM_MAX : b && !a ? -FEED_RPM_MAX : 0;
        if (target == 0 && fabs(m->rpm) < 1) {
            m->rpm = 0;
            continue;
        }
        double k = exp(-dt / FEED_TAU);
        double turns = (target * dt + (m->rpm - target) * FEED_TAU * (1 - k)) / 60;
        m->rpm = target + (m->rpm - target) * k;
        m->turns += fabs(turns);
        gpio_set_input(m->tach_port, m->tach_pin, (long)floor(m->turns * 2) & 1);
        int dir = turns > 0 ? 1 : 2;
        double mm = fabs(turns) / FEED_RATIO * WHEEL_MM;
        for (int l = 0; l < 4; l++) {
            Lane *ln = &lanes[l];
            if (ln->feeder == f && ln->dir == dir && lane_at(ln, 0) && ln->tip < PATH_GEARS) {
                lane_move(l, MIN(mm, PATH_GEARS - ln->tip));
            }
        }
    }
}

static void feeder_host(int unit, int index, uint32_t value)
{
    if (index < 0 || index >= 4) {
        return;
    }
    Lane *ln = &lanes[index];
    feeders_advance();
    if (unit == 1) {            /* the head's extruder, on filament in its gears */
        if (lane_at(ln, PATH_GEARS - 0.01)) {
            lane_move(index, (int32_t)value / 1000.0);
        }
    } else if (unit == 2) {
        if (value == 3) {
            if (ln->present && ln->tail == NO_TAIL) {
                ln->tail = 0;
                qemu_log("kiln-u1: lane %d: the spool ran out\n", index);
            }
        } else {
            ln->present = value != 0;
            ln->tip = value == 2 ? PATH_NOZZLE : value == 1 ? 0 : -1;
            ln->tail = NO_TAIL;
            qemu_log("kiln-u1: lane %d %s\n", index,
                     value == 2 ? "loaded" : value == 1 ? "put in at the port" : "empty");
        }
        lane_update(index);
    }
}

static void feeders_reset(void)
{
    feed_t_last = qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL);
    for (int f = 0; f < 2; f++) {
        feeders[f].rpm = 0;
    }
    for (int l = 0; l < 4; l++) {
        lanes[l].sent = -1;     /* the heads hear it again */
        lane_update(l);
    }
}

static void feeders_init(void)
{
    for (int l = 0; l < 4; l++) {
        lanes[l].present = true;
        lanes[l].tip = PATH_NOZZLE;
        lanes[l].tail = NO_TAIL;
        lanes[l].sent = -1;
    }
    feed_t_last = qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL);
    /* the machine's reset at start sends the lanes */
}

/****************************************************************
 * The top cover's fans (its [purifier]): the exhaust fan (PA8, TIM1
 * channel 1) and the inner fan (PA9, TIM1 channel 2, behind the G3 /
 * activated carbon / H12 HEPA filter), both hardware PWM, inverted (the
 * host sends 1 - speed), powered through PE15 (power_enable_pin, on while
 * either runs). The inner fan's tachometer is PA6: 2 pulses a turn,
 * Klipper's counter counts both edges. Without the cover nothing turns.
 * Each fan's speed goes to the host (EV_FAN, unit the fan, value rpm).
 ****************************************************************/

#define EV_FAN        14        /* unit: 0 exhaust, 1 inner; value: rpm */
#define TIM1_BASE     0x40012c00
#define FAN_TAU       0.6       /* s, spin-up and run-down */
#define FAN_EN_PORT   4
#define FAN_EN_PIN    15
typedef struct {
    uint8_t pin;                /* on port A, its TIM1 channel's */
    uint8_t ccr;                /* CCRx's offset */
    int8_t tach_pin;            /* on port A, -1 none */
    double rpm_max, rpm, turns;
    uint32_t sent;
} HatFan;
static HatFan hat_fans[2] = {
    { 8, 0x34, -1, 4200 },      /* exhaust */
    { 9, 0x38, 6, 3600 },       /* inner */
};
static int64_t fans_t_last;

static double fan_duty(HatFan *f)
{
    if (!hat_present || pin_mode(0, f->pin) != 2
        || pin_mode(FAN_EN_PORT, FAN_EN_PIN) != 1
        || !((gpio[FAN_EN_PORT].odr >> FAN_EN_PIN) & 1)) {
        return 0;
    }
    uint32_t arr = store_get(TIM1_BASE + 0x2c) & 0xffff;
    uint32_t ccr = store_get(TIM1_BASE + f->ccr) & 0xffff;
    return CLAMP(1.0 - (double)ccr / (arr + 1), 0.0, 1.0);
}

static void fans_advance(void)
{
    if (board != &board_main) {
        return;
    }
    int64_t now = qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL);
    double dt = (now - fans_t_last) / 1e9;
    if (dt <= 0) {
        return;
    }
    fans_t_last = now;
    for (int i = 0; i < 2; i++) {
        HatFan *f = &hat_fans[i];
        double target = fan_duty(f) * f->rpm_max;
        if (target == 0 && f->rpm < 1) {
            f->rpm = 0;
        } else {
            double k = exp(-dt / FAN_TAU);
            f->turns += (target * dt + (f->rpm - target) * FAN_TAU * (1 - k)) / 60;
            f->rpm = target + (f->rpm - target) * k;
        }
        if (f->tach_pin >= 0) {
            gpio_set_input(0, f->tach_pin, (long)floor(f->turns * 4) & 1);
        }
        uint32_t rpm = (uint32_t)lround(f->rpm);
        if ((rpm == 0) != (f->sent == 0) || abs((int)rpm - (int)f->sent) >= 50) {
            f->sent = rpm;
            kiln_event(EV_FAN, i, 0, rpm);
        }
    }
}

static void fans_reset(void)
{
    fans_t_last = qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL);
    for (int i = 0; i < 2; i++) {
        hat_fans[i].rpm = 0;
        hat_fans[i].sent = UINT32_MAX;   /* the host hears it again */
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


static void motion_gpio(int port, uint32_t old_odr)
{
    if (board == &board_main) {
        spi_cs_changed(port, old_odr);
        motion_steps(port, old_odr);
    } else {
        head_steps(port, old_odr);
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
    coil_reset();
    tmc2209_reset(&tmcu);
    if (board == &board_main) {
        docks_reset();
        feeders_reset();
        fans_reset();
        motion_inputs();
    }
    for (int i = 0; i < 2; i++) {
        memset(adcs[i].reg, 0, sizeof(adcs[i].reg));
        timer_del(adcs[i].done);
    }
    u_sr = SR_TXE | SR_TC;
    u_cr1 = u_cr2 = u_cr3 = u_brr = u_dr = 0;
    u_rx_since_idle = u_idle_sr_read = false;
    if (usart_idle_timer) {
        timer_del(usart_idle_timer);
    }
    usart_update();
    dma_reset();
    if (board == &board_head) {
        otg_reset();
    }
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
    /* unpowered (kiln_power_register): Klipper's idle idiom in a loop,
     * "cpsie i; wfi; cpsid i; b", so lockstep's idle point sees it; with
     * every interrupt source in its reset state nothing wakes it */
    stl_le_p(sm, 0xbf30b662);
    stl_le_p(sm + 4, 0xe7fbb672);
    stw_le_p(sm + 0x7e0, b->flash / KiB);
    const uint8_t uid[12] = { 'K', 'i', 'l', 'n', 'S', 'i', 'm', 0, 'U', '1', b->uid,
                              b == &board_head ? (uint8_t)u1_unit() : 0 };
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
    usart_idle_timer = timer_new_ns(QEMU_CLOCK_VIRTUAL, usart_idle, NULL);
    if (b == &board_main) {
        memory_region_init_io(&dma_mr, NULL, &dma_ops, NULL, "u1.dma1", 0x400);
        memory_region_add_subregion_overlap(sys, DMA1_ADDR, &dma_mr, 1);
    }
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
    if (b == &board_main) {
        motion_init();
    }
    heaters_init(b == &board_main ? &bed_heater : &hotend_heater);
    if (b == &board_main) {
        feeders_init();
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
        memory_region_init_io(&tmr5_mr, NULL, &tmr5_ops, NULL, "u1.tmr5", 0x400);
        memory_region_add_subregion_overlap(sys, TMR5_BASE, &tmr5_mr, 1);
        coil_timer = timer_new_ns(QEMU_CLOCK_VIRTUAL, coil_fire, NULL);
        quiet_pins[EXT_STEP_PORT] |= 1u << EXT_STEP_PIN;
        filament_switch_update();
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
    /* a clock read: no BQL (needs qemu patch 0013) */
    memory_region_enable_lockless_io(&dwt_mr);
    memory_region_add_subregion_overlap(&armv7m.container, DWT_BASE, &dwt_mr, 0);

    static const KilnHostHooks hooks = { .level = gpio_set_input, .analog = analog_set,
                                         .value = host_value };
    kiln_common_init(&hooks);
    qemu_register_reset(kiln_u1_reset, NULL);
    usart_irq = qdev_get_gpio_in(dev, b->usart_irq);
    if (b == &board_main) {
        for (int c = 0; c < DMA_CHANNELS; c++) {
            dma_irq[c] = qdev_get_gpio_in(dev, DMA1_IRQ + c);
        }
    }
    if (b == &board_head) {
        tmr5_irq = qdev_get_gpio_in(dev, TMR5_IRQ);
        otg_init(sys, dev);
    }
    if (KB) {
        kiln_serial_attach(link_bridge_can_receive, link_bridge_receive, 921600);
    } else {
        qemu_chr_fe_init(&usart_chr, serial_hd(0), &error_fatal);
        qemu_chr_fe_set_handlers(&usart_chr, link_can_receive, link_receive,
                                 NULL, NULL, NULL, NULL, true);
    }

    /* -kernel: a klipper.bin, linked at 0x08000000 */
    armv7m_load_kernel(armv7m.cpu, machine->kernel_filename, FLASH_BASE, b->flash);
    /* the SoC switches the boards' supplies (lava_io MAIN_MCU_POWER,
     * HEAD_MCU_POWER): unpowered, the core idles in a loop at the start
     * of system memory (unused there) */
    kiln_power_register(SYSMEM_BASE);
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
