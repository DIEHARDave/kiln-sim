/*
 * Kiln simulator: the FLSun V400's accelerometer board, an ADXL345 on a
 * small USB board of its own (machine kiln-flsun-v400-adxl). Its chip is an
 * STM32F103 clone (a GD32 type: a Cortex-M4 at 72 MHz, 128 KiB of flash,
 * 32 KiB of RAM) that runs Klipper from 0x08000000 with no boot loader and
 * with read protection on. It boots the board's whole flash, so it runs
 * what FLSun ships (Klipper v0.10) and takes another firmware in place, over
 * its own USB cable, as the board does.
 *
 * Modeled: flash with its controller (2 KiB pages; read protection
 * write-locks the first 4 KiB), kept in a file; SRAM, which a reset leaves
 * alone; system memory (sizes, unique ID), the option bytes; RCC ready bits;
 * GPIO A-G; SPI1 with the ADXL345 (chip select PA4); the USB full speed
 * device controller (packet memory, endpoint registers, double-buffered bulk
 * endpoints) with a host at the cable's other end; the independent watchdog;
 * the DWT cycle counter (Klipper's clock). Every other peripheral register
 * reads back what was written. A page erase or a half-word's programming
 * takes no time.
 *
 * The host does what Linux does: it resets the board and enumerates it when
 * D+ goes up, sets up its serial port (cdc_acm), then moves bytes between
 * the port and the bulk endpoints: the browser bridge's, or the serial
 * chardev's. EV_USB tells the page when the port is there (value 1) or gone
 * (0). The board has a fixed pull-up on D+, so it is gone while the firmware
 * holds D+ low (Klipper does for 5 ms at its start) or without its supply.
 *
 * The acceleration comes from the host (IN_VALUE, unit 0, index the axis),
 * in the chip's LSB at full resolution (3.9 mg); at rest 1 g on Z.
 *
 * Register layouts from ST's RM0008 and Klipper's lib/stm32f1; the board as
 * read out over its USB. Built on kiln_flsun.c (the chip) and kiln_m1d.c
 * (the host).
 *
 * Copyright (C) 2026  Hunter Laux
 * SPDX-License-Identifier: GPL-2.0-or-later
 */

#include "qemu/osdep.h"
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
#include "system/address-spaces.h"
#include "system/system.h"
#include "system/reset.h"
#include "system/runstate.h"
#include "exec/icount.h"
#include "chardev/char-fe.h"
#include "kiln_common.h"

#define CPU_HZ          72000000ULL
#define FLASH_BASE      0x08000000
#define FLASH_SIZE      (128 * KiB)
#define FLASH_PAGE      (2 * KiB)
#define FLASH_LOCKED    (4 * KiB)       /* what read protection write-locks */
#define SRAM_BASE       0x20000000
#define SRAM_SIZE       (32 * KiB)
#define SYSMEM_BASE     0x1ffff000
#define SYSMEM_SIZE     0x800
#define OFF_LOOP        0x100           /* in system memory: unused there */
#define OPTB_BASE       0x1ffff800
#define OPTB_SIZE       0x10
#define PERIPH_BASE     0x40000000
#define PERIPH_SIZE     0x20000000
#define IWDG_BASE       0x40003000
#define USB_REGS        0x40005c00
#define USB_PMA         0x40006000
#define GPIO_BASE       0x40010800      /* A; B-G every 0x400 */
#define NPORTS          7
#define SPI1_BASE       0x40013000
#define RCC_BASE        0x40021000
#define FPEC_BASE       0x40022000
#define DWT_BASE        0xe0001000
#define USB_LP_IRQ      20
#define NUM_IRQ         60

#define EV_USB          22              /* the serial port on the host: 1 there, 0 gone */

#define ADXL_CS_PIN     4               /* PA4 */
#define DP_PIN          12              /* PA12: USB D+ */

static ARMv7MState armv7m;
static MemoryRegion flash, flash_alias, sram, sysmem, optbytes;

static int64_t now_ns(void)
{
    return qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL);
}

/****************************************************************
 * Peripheral registers without a model: a sparse store
 ****************************************************************/

static GHashTable *regs;
static MemoryRegion periph_mr;

static uint32_t store_get(hwaddr a)
{
    return GPOINTER_TO_UINT(g_hash_table_lookup(regs, GUINT_TO_POINTER(a)));
}

static void store_set(hwaddr a, uint32_t v)
{
    g_hash_table_insert(regs, GUINT_TO_POINTER(a), GUINT_TO_POINTER(v));
}

static uint64_t periph_read(void *opaque, hwaddr off, unsigned size)
{
    hwaddr a = PERIPH_BASE + off;
    return store_get(a & ~3ULL) >> ((a & 3) * 8);
}

static void periph_write(void *opaque, hwaddr off, uint64_t val, unsigned size)
{
    hwaddr a = PERIPH_BASE + off;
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
    case 0x004:
        return (uint32_t)muldiv64(now_ns() - dwt_base_ns, CPU_HZ, NANOSECONDS_PER_SECOND);
    }
    return 0;
}

static void dwt_write(void *opaque, hwaddr off, uint64_t val, unsigned size)
{
    if (off == 0x000) {
        dwt_ctrl = val;
    } else if (off == 0x004) {
        dwt_base_ns = now_ns() - (int64_t)muldiv64(val, NANOSECONDS_PER_SECOND, CPU_HZ);
    }
}

static const MemoryRegionOps dwt_ops = {
    .read = dwt_read,
    .write = dwt_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .valid = { .min_access_size = 4, .max_access_size = 4 },
};

/****************************************************************
 * The flash and its controller (FPEC: KEYR, SR, CR, AR). Programming a
 * half-word that isn't erased (except to 0) is PGERR; an erase or a write in
 * the pages read protection locks is WRPRTERR and does nothing.
 *
 * The machine property "flash" names the file (128 KiB) the flash is read
 * from at power on and written back to, soon after a change and at a reset.
 ****************************************************************/

#define SR_PGERR        0x04
#define SR_WRPRTERR     0x10
#define SR_EOP          0x20
#define CR_PG           0x01
#define CR_PER          0x02
#define CR_MER          0x04
#define CR_STRT         0x40
#define CR_LOCK         0x80
#define FLASH_SAVE_NS   (10 * SCALE_MS)

static MemoryRegion fpec_mr;
static uint32_t fpec_acr, fpec_sr, fpec_cr = CR_LOCK, fpec_ar;
static int fpec_key;
static char *flash_file;
static int flash_fd = -1;
static uint32_t dirty_from = FLASH_SIZE, dirty_to;
static QEMUTimer *flash_timer;

static uint8_t *flash_mem(void)
{
    return memory_region_get_ram_ptr(&flash);
}

static void flash_save(void *opaque)
{
    if (dirty_from < dirty_to && flash_fd >= 0) {
        uint32_t n = dirty_to - dirty_from;
        if (pwrite(flash_fd, flash_mem() + dirty_from, n, dirty_from) != n) {
            error_report("kiln-adxl: %s: write failed", flash_file);
        }
    }
    dirty_from = FLASH_SIZE;
    dirty_to = 0;
}

static void flash_changed(uint32_t off, uint32_t len)
{
    memory_region_flush_rom_device(&flash, off, len);
    dirty_from = MIN(dirty_from, off);
    dirty_to = MAX(dirty_to, off + len);
    if (!timer_pending(flash_timer)) {
        timer_mod(flash_timer, now_ns() + FLASH_SAVE_NS);
    }
}

static void flash_erase(uint32_t off)
{
    if (off < FLASH_LOCKED) {
        qemu_log("kiln-adxl: erase at 0x%08x refused: read protection locks it\n",
                 FLASH_BASE + off);
        fpec_sr |= SR_WRPRTERR;
        return;
    }
    if (off < FLASH_SIZE) {
        memset(flash_mem() + off, 0xff, FLASH_PAGE);
        flash_changed(off, FLASH_PAGE);
    }
    fpec_sr |= SR_EOP;
}

static uint64_t flash_dev_read(void *opaque, hwaddr off, unsigned size)
{
    return ldn_le_p(flash_mem() + off, size);   /* not used: reads go to RAM */
}

static void flash_dev_write(void *opaque, hwaddr off, uint64_t val, unsigned size)
{
    if (!(fpec_cr & CR_PG) || (fpec_cr & CR_LOCK) || size != 2) {
        /* the chip takes half-words only */
        qemu_log("kiln-adxl: %u-byte flash write at 0x%08" HWADDR_PRIx " refused (CR 0x%x)\n",
                 size, FLASH_BASE + off, fpec_cr);
        fpec_sr |= SR_PGERR;
        return;
    }
    if (off < FLASH_LOCKED) {
        fpec_sr |= SR_WRPRTERR;
        return;
    }
    if (lduw_le_p(flash_mem() + off) != 0xffff && val != 0) {
        fpec_sr |= SR_PGERR;
        return;
    }
    stw_le_p(flash_mem() + off, val);
    flash_changed(off, 2);
    fpec_sr |= SR_EOP;
}

static const MemoryRegionOps flash_dev_ops = {
    .read = flash_dev_read,
    .write = flash_dev_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .valid = { .min_access_size = 1, .max_access_size = 4 },
};

static uint64_t fpec_read(void *opaque, hwaddr off, unsigned size)
{
    switch (off) {
    case 0x00: return fpec_acr;
    case 0x0c: return fpec_sr;
    case 0x10: return fpec_cr;
    case 0x14: return fpec_ar;
    case 0x1c: return 0x03fffffe;               /* OBR: RDPRT, read protected */
    case 0x20: return 0xffffffff;               /* WRPR: no pages of its own */
    }
    return 0;
}

static void fpec_write(void *opaque, hwaddr off, uint64_t val, unsigned size)
{
    switch (off) {
    case 0x00:
        fpec_acr = val;
        break;
    case 0x04:                                  /* KEYR */
        if (fpec_key == 0 && val == 0x45670123) {
            fpec_key = 1;
        } else if (fpec_key == 1 && val == 0xcdef89ab) {
            fpec_key = 2;
            fpec_cr &= ~CR_LOCK;
        } else {
            fpec_key = -1;                      /* locked till reset */
        }
        break;
    case 0x0c:
        fpec_sr &= ~(val & (SR_PGERR | SR_WRPRTERR | SR_EOP));  /* rc_w1 */
        break;
    case 0x10:
        if (fpec_cr & CR_LOCK) {
            break;
        }
        fpec_cr = val & ~CR_STRT;
        if (val & CR_LOCK) {
            fpec_key = 0;
        }
        if ((val & CR_STRT) && (val & CR_PER)) {
            flash_erase((fpec_ar - FLASH_BASE) & ~(FLASH_PAGE - 1));
        } else if ((val & CR_STRT) && (val & CR_MER)) {
            fpec_sr |= SR_WRPRTERR;             /* some pages are locked */
        }
        break;
    case 0x14:
        fpec_ar = val;
        break;
    }
}

static const MemoryRegionOps fpec_ops = {
    .read = fpec_read,
    .write = fpec_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .valid = { .min_access_size = 1, .max_access_size = 4 },
};

static char *machine_get_flash(Object *obj, Error **errp)
{
    return g_strdup(flash_file ? flash_file : "");
}

static void machine_set_flash(Object *obj, const char *value, Error **errp)
{
    g_free(flash_file);
    flash_file = g_strdup(value);
}

/****************************************************************
 * The ADXL345: its registers as Klipper uses them. In measure mode with
 * the FIFO streaming it takes a sample at the BW_RATE rate into its 32
 * entries; an overrun drops the oldest.
 ****************************************************************/

#define R_DEVID         0x00
#define R_BW_RATE       0x2c
#define R_POWER_CTL     0x2d
#define R_DATAX0        0x32
#define R_FIFO_CTL      0x38
#define R_FIFO_STATUS   0x39
#define FIFO_N          32

static struct {
    uint8_t reg[64];
    int16_t fifo[FIFO_N][3];
    int head, count;
    int64_t next;               /* the next sample's time; 0: not sampling */
    int16_t accel[3];
    uint32_t noise;
    /* the transfer going on, from the chip select */
    int n;
    uint8_t cmd;
    bool popped;
    int16_t sample[3];
} acc = { .accel = { 0, 0, 256 }, .noise = 0x12345678 };

static void acc_power_on(void)
{
    memset(acc.reg, 0, sizeof(acc.reg));
    acc.reg[R_DEVID] = 0xe5;
    acc.reg[R_BW_RATE] = 0x0a;
    acc.head = acc.count = 0;
    acc.next = 0;
    acc.n = 0;
    acc.popped = false;
}

static int acc_noise(void)
{
    acc.noise = acc.noise * 1103515245u + 12345u;
    return (int)((acc.noise >> 16) % 5) - 2;    /* +-2 LSB */
}

/* The samples taken since the last look */
static void acc_catch_up(void)
{
    if (!(acc.reg[R_POWER_CTL] & 0x08) || !(acc.reg[R_FIFO_CTL] & 0xc0)) {
        acc.next = 0;
        return;
    }
    /* rate code 0x0f: 3200 Hz, each step below halves it */
    int64_t now = now_ns(), step = 312500LL << (15 - (acc.reg[R_BW_RATE] & 0x0f));
    if (!acc.next) {
        acc.next = now + step;
    }
    if (acc.next + (FIFO_N + 1) * step < now) { /* long unread: the last ones count */
        acc.next += (now - acc.next) / step * step - FIFO_N * step;
    }
    while (acc.next <= now) {
        if (acc.count == FIFO_N) {
            acc.head = (acc.head + 1) % FIFO_N;
            acc.count--;
        }
        int16_t *s = acc.fifo[(acc.head + acc.count) % FIFO_N];
        for (int i = 0; i < 3; i++) {
            s[i] = acc.accel[i] + acc_noise();
        }
        acc.count++;
        acc.next += step;
    }
}

static uint8_t acc_byte(uint8_t in)
{
    if (acc.n++ == 0) {
        acc.cmd = in;           /* bit 7: read, bit 6: multi-byte */
        acc_catch_up();
        return 0;
    }
    int r = ((acc.cmd & 0x3f) + ((acc.cmd & 0x40) ? acc.n - 2 : 0)) & 0x3f;
    if (acc.cmd & 0x80) {
        if (r == R_FIFO_STATUS) {
            return acc.count;
        }
        if (r < R_DATAX0 || r >= R_FIFO_CTL) {
            return acc.reg[r];
        }
        if (!acc.popped) {
            acc.popped = true;
            if (acc.count) {
                memcpy(acc.sample, acc.fifo[acc.head], sizeof(acc.sample));
            }
        }
        uint16_t v = acc.sample[(r - R_DATAX0) / 2];
        return (r - R_DATAX0) & 1 ? v >> 8 : v;
    }
    if (r != R_DEVID && r < 0x39 && !(r >= R_DATAX0 && r < R_FIFO_CTL)) {
        acc.reg[r] = in;
        if (r == R_FIFO_CTL && !(in & 0xc0)) {
            acc.count = 0;      /* bypass mode empties the FIFO */
        }
        if (r == R_POWER_CTL || r == R_FIFO_CTL || r == R_BW_RATE) {
            acc.next = 0;
        }
    }
    return 0;
}

static void acc_select(bool on)
{
    if (!on && acc.popped && acc.count) {
        /* the sample leaves the FIFO once read: FIFO_STATUS in the same
         * burst still counts it */
        acc.head = (acc.head + 1) % FIFO_N;
        acc.count--;
    }
    acc.n = 0;
    acc.popped = false;
}

/****************************************************************
 * GPIO: STM32F1 layout (CRL, CRH, IDR, ODR, BSRR, BRR, LCKR)
 ****************************************************************/

typedef struct {
    uint32_t cr[2], odr;
    MemoryRegion mr;
} GpioPort;
static GpioPort gpio[NPORTS];

static void usb_wire(void);

static unsigned pin_cfg(int port, int pin)
{
    return (gpio[port].cr[pin / 8] >> ((pin % 8) * 4)) & 0xf;
}

/* A general purpose output driven low */
static bool pin_low(int port, int pin)
{
    unsigned c = pin_cfg(port, pin);
    return (c & 3) && !(c & 8) && !((gpio[port].odr >> pin) & 1);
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
            unsigned c = pin_cfg(port, pin);
            /* an output, or an input pulled up or down by ODR */
            if ((c & 3) || (c >> 2) == 2) {
                v |= g->odr & (1u << pin);
            }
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
    bool selected = pin_low(0, ADXL_CS_PIN);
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
    if (port == 0) {
        if (pin_low(0, ADXL_CS_PIN) != selected) {
            acc_select(!selected);
        }
        usb_wire();
    }
}

static const MemoryRegionOps gpio_ops = {
    .read = gpio_read,
    .write = gpio_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .valid = { .min_access_size = 2, .max_access_size = 4 },
};

/****************************************************************
 * SPI1: a byte goes and comes at once
 ****************************************************************/

static MemoryRegion spi_mr;
static uint32_t spi_cr1, spi_cr2;
static uint8_t spi_rx;
static bool spi_rxne;

static uint64_t spi_read(void *opaque, hwaddr off, unsigned size)
{
    switch (off) {
    case 0x00: return spi_cr1;
    case 0x04: return spi_cr2;
    case 0x08: return 0x02 | (spi_rxne ? 0x01 : 0);     /* TXE, RXNE */
    case 0x0c:
        spi_rxne = false;
        return spi_rx;
    }
    return 0;
}

static void spi_write(void *opaque, hwaddr off, uint64_t val, unsigned size)
{
    if (off == 0x00) {
        spi_cr1 = val;
    } else if (off == 0x04) {
        spi_cr2 = val;
    } else if (off == 0x0c && (spi_cr1 & 0x40)) {       /* SPE */
        spi_rx = pin_low(0, ADXL_CS_PIN) ? acc_byte(val) : 0xff;
        spi_rxne = true;
    }
}

static const MemoryRegionOps spi_ops = {
    .read = spi_read,
    .write = spi_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .valid = { .min_access_size = 1, .max_access_size = 4 },
};

/****************************************************************
 * The USB device controller: 8 endpoint registers, 512 bytes of packet
 * memory (each half-word of it in a word), and the buffer table in it.
 *
 * A bulk endpoint with EP_KIND set is double-buffered in its one
 * direction: the data toggle picks the buffer the controller uses, the
 * other direction's toggle bit (SW_BUF) the one the firmware has. After a
 * packet that leaves both equal the controller answers NAK until the
 * firmware flips SW_BUF, or makes the endpoint valid again; the status
 * stays valid.
 ****************************************************************/

#define EPS             8
#define EP_CTR_RX       0x8000
#define EP_DTOG_RX      0x4000
#define EP_STAT_RX      0x3000
#define EP_SETUP        0x0800
#define EP_TYPE         0x0600
#define EP_KIND         0x0100
#define EP_CTR_TX       0x0080
#define EP_DTOG_TX      0x0040
#define EP_STAT_TX      0x0030
#define EP_EA           0x000f
#define EP_TOGGLES      (EP_DTOG_RX | EP_STAT_RX | EP_DTOG_TX | EP_STAT_TX)
#define STAT_DISABLED   0
#define STAT_STALL      1
#define STAT_NAK        2
#define STAT_VALID      3

#define ISTR_CTR        0x8000
#define ISTR_RESET      0x0400
#define ISTR_DIR        0x0010
#define CNTR_FRES       0x0001
#define CNTR_PDWN       0x0002

static struct {
    MemoryRegion mr, pma_mr;
    qemu_irq irq;
    QEMUTimer *timer;           /* the host's next step */
    uint16_t ep[EPS];
    bool blocked[EPS];          /* double-buffered: no buffer for the controller */
    uint16_t cntr, istr, daddr, btable;
    uint16_t pma[256];
} usb;

static void usb_kick(int64_t ns)
{
    timer_mod_anticipate_ns(usb.timer, now_ns() + ns);
}

static unsigned stat_rx(int e)
{
    return (usb.ep[e] & EP_STAT_RX) >> 12;
}

static unsigned stat_tx(int e)
{
    return (usb.ep[e] & EP_STAT_TX) >> 4;
}

static bool ep_double(int e)
{
    return (usb.ep[e] & (EP_TYPE | EP_KIND)) == EP_KIND;        /* bulk */
}

/* The endpoint register with address `addr`, or -1 */
static int ep_find(int addr, bool in)
{
    for (int e = 0; e < EPS; e++) {
        if ((usb.ep[e] & EP_EA) == addr && (in ? stat_tx(e) : stat_rx(e)) != STAT_DISABLED) {
            return e;
        }
    }
    return -1;
}

static uint16_t *pma_word(unsigned byte)
{
    return &usb.pma[(byte / 2) % ARRAY_SIZE(usb.pma)];
}

/* A buffer's descriptor: its address and its count, buffer 0 or 1 */
static uint16_t *btable_entry(int e, int buf)
{
    return pma_word(usb.btable + 8 * e + 4 * buf);
}

static uint16_t usb_istr(void)
{
    uint16_t v = usb.istr;
    int found = -1;
    for (int pass = 0; pass < 2 && found < 0; pass++) { /* double-buffered ones first */
        for (int e = 0; e < EPS && found < 0; e++) {
            if ((usb.ep[e] & (EP_CTR_RX | EP_CTR_TX)) && ep_double(e) == !pass) {
                found = e;
            }
        }
    }
    if (found >= 0) {
        v |= ISTR_CTR | found | (usb.ep[found] & EP_CTR_RX ? ISTR_DIR : 0);
    }
    return v;
}

static void usb_update(void)
{
    qemu_set_irq(usb.irq, (usb_istr() & usb.cntr & 0xff00) != 0);
}

/* A packet to the board: false when it answers NAK (or not at all) */
static bool usb_packet_out(int addr, bool setup, const uint8_t *data, int len)
{
    int e = ep_find(addr, false);
    if (e < 0 || (usb.ep[e] & EP_CTR_RX)) {
        return false;
    }
    bool dbl = ep_double(e);
    if (!setup && (stat_rx(e) != STAT_VALID || (dbl && usb.blocked[e]))) {
        return false;
    }
    uint16_t *d = btable_entry(e, dbl ? !!(usb.ep[e] & EP_DTOG_RX) : 1);
    unsigned at = d[0];
    for (int i = 0; i < len; i += 2) {
        *pma_word(at + i) = data[i] | (i + 1 < len ? data[i + 1] << 8 : 0);
    }
    d[1] = (d[1] & 0xfc00) | len;
    usb.ep[e] |= EP_CTR_RX;
    if (setup) {
        /* both directions NAK till the firmware has read it; DATA1 next */
        usb.ep[e] &= ~(EP_STAT_RX | EP_STAT_TX);
        usb.ep[e] |= EP_SETUP | EP_DTOG_RX | EP_DTOG_TX | (STAT_NAK << 12) | (STAT_NAK << 4);
        return true;
    }
    usb.ep[e] = (usb.ep[e] & ~EP_SETUP) ^ EP_DTOG_RX;
    if (dbl) {
        usb.blocked[e] = !(usb.ep[e] & EP_DTOG_RX) == !(usb.ep[e] & EP_DTOG_TX);
    } else {
        usb.ep[e] = (usb.ep[e] & ~EP_STAT_RX) | (STAT_NAK << 12);
    }
    return true;
}

/* A packet from the board: its length, or -1 when it answers NAK */
static int usb_packet_in(int addr, uint8_t *data, int max)
{
    int e = ep_find(addr, true);
    if (e < 0 || (usb.ep[e] & EP_CTR_TX) || stat_tx(e) != STAT_VALID) {
        return -1;
    }
    bool dbl = ep_double(e);
    if (dbl && usb.blocked[e]) {
        return -1;
    }
    uint16_t *d = btable_entry(e, dbl ? !!(usb.ep[e] & EP_DTOG_TX) : 0);
    int len = MIN(d[1] & 0x3ff, max);
    for (int i = 0; i < len; i++) {
        data[i] = *pma_word(d[0] + i) >> ((i & 1) * 8);
    }
    usb.ep[e] = (usb.ep[e] | EP_CTR_TX) ^ EP_DTOG_TX;
    if (dbl) {
        usb.blocked[e] = !(usb.ep[e] & EP_DTOG_RX) == !(usb.ep[e] & EP_DTOG_TX);
    } else {
        usb.ep[e] = (usb.ep[e] & ~EP_STAT_TX) | (STAT_NAK << 4);
    }
    return len;
}

static bool usb_stalled(bool in)
{
    return (in ? stat_tx(0) : stat_rx(0)) == STAT_STALL;
}

static uint64_t usb_read(void *opaque, hwaddr off, unsigned size)
{
    switch (off) {
    case 0x00 ... 0x1c: return usb.ep[off / 4];
    case 0x40: return usb.cntr;
    case 0x44: return usb_istr();
    case 0x48: return (now_ns() / SCALE_MS) & 0x7ff;    /* FNR */
    case 0x4c: return usb.daddr;
    case 0x50: return usb.btable;
    }
    return 0;
}

static void usb_ep_write(int e, uint16_t val)
{
    uint16_t old = usb.ep[e];
    uint16_t v = (old & EP_SETUP) | (val & (EP_TYPE | EP_KIND | EP_EA))
        | (old & val & (EP_CTR_RX | EP_CTR_TX))         /* cleared by writing 0 */
        | ((old ^ val) & EP_TOGGLES);                   /* flipped by writing 1 */
    usb.ep[e] = v;
    if (ep_double(e)) {
        /* one direction only: SW_BUF is the other one's toggle */
        bool in = stat_tx(e) != STAT_DISABLED && stat_rx(e) == STAT_DISABLED;
        if ((val & (in ? EP_DTOG_RX : EP_DTOG_TX))
            || (val & (in ? EP_STAT_TX : EP_STAT_RX))) {
            usb.blocked[e] = false;
        }
    }
    usb_kick(0);
}

static void usb_write(void *opaque, hwaddr off, uint64_t val, unsigned size)
{
    switch (off) {
    case 0x00 ... 0x1c:
        usb_ep_write(off / 4, val);
        break;
    case 0x40:
        usb.cntr = val;
        if (val & CNTR_FRES) {
            memset(usb.ep, 0, sizeof(usb.ep));
            usb.istr = 0;
        }
        break;
    case 0x44:
        usb.istr &= val;                                /* rc_w0 */
        break;
    case 0x4c:
        usb.daddr = val & 0xff;
        break;
    case 0x50:
        usb.btable = val & 0xfff8;
        break;
    }
    usb_update();
}

static const MemoryRegionOps usb_ops = {
    .read = usb_read,
    .write = usb_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .valid = { .min_access_size = 2, .max_access_size = 4 },
};

static uint64_t pma_read(void *opaque, hwaddr off, unsigned size)
{
    return off & 2 ? 0 : usb.pma[off / 4];
}

static void pma_write(void *opaque, hwaddr off, uint64_t val, unsigned size)
{
    if (!(off & 2)) {
        usb.pma[off / 4] = val;
    }
}

static const MemoryRegionOps pma_ops = {
    .read = pma_read,
    .write = pma_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .valid = { .min_access_size = 2, .max_access_size = 4 },
};

/****************************************************************
 * The host at the cable's other end
 ****************************************************************/

#define USB_STEP_NS     3000            /* its turn-around */
#define USB_BYTE_NS     700             /* a byte at 12 Mbit/s, stuffing and all */
#define USB_DEBOUNCE_NS (100 * SCALE_MS)
#define USB_TIMEOUT_NS  (5000LL * SCALE_MS) /* a request nobody answers */
#define BULK_SIZE       64

enum { UH_OFF, UH_ATTACHED, UH_START, UH_SETUP, UH_DATA_IN, UH_STATUS_OUT, UH_DATA_OUT,
       UH_STATUS_IN, UH_READY };

static CharFrontend chr;
static struct {
    int phase, req;
    int64_t since;                      /* the request's start */
    uint8_t setup[8];
    uint8_t buf[256];
    int got, want, ep0;
    uint16_t total;
    uint8_t strings[3];                 /* manufacturer, product, serial number */
    char name[3][64];
    int bulk_in, bulk_out;              /* the endpoints, from its descriptor */
    uint8_t stage[1024];                /* the port's bytes to the board */
    int staged;
} uh;

static void usb_setup(uint8_t type, uint8_t request, uint16_t value, uint16_t index,
                      uint16_t length)
{
    uh.setup[0] = type;
    uh.setup[1] = request;
    stw_le_p(uh.setup + 2, value);
    stw_le_p(uh.setup + 4, index);
    stw_le_p(uh.setup + 6, length);
    uh.got = 0;
    uh.want = length;
    uh.since = now_ns();
    uh.phase = UH_SETUP;
}

/* Linux's enumeration, then what opening the port sends */
static void usb_request(void)
{
    memset(uh.buf, 0, sizeof(uh.buf));
    switch (uh.req) {
    case 0: usb_setup(0x80, 6, 0x0100, 0, 8); break;            /* device descriptor */
    case 1: usb_setup(0x00, 5, 2, 0, 0); break;                 /* SET_ADDRESS */
    case 2: usb_setup(0x80, 6, 0x0100, 0, 18); break;
    case 3: usb_setup(0x80, 6, 0x0200, 0, 9); break;            /* configuration */
    case 4: usb_setup(0x80, 6, 0x0200, 0, MIN(uh.total, 255)); break;
    case 5: case 6: case 7:                                     /* its strings */
        usb_setup(0x80, 6, 0x0300 | uh.strings[uh.req - 5], 0x0409, 255);
        break;
    case 8: usb_setup(0x00, 9, 1, 0, 0); break;                 /* SET_CONFIGURATION */
    case 9:                                                     /* SET_LINE_CODING */
        stl_le_p(uh.buf, 250000);
        uh.buf[6] = 8;
        usb_setup(0x21, 0x20, 0, 0, 7);
        break;
    case 10: usb_setup(0x21, 0x22, 3, 0, 0); break;             /* DTR, RTS */
    default:
        uh.phase = UH_READY;
        qemu_log("kiln-adxl: usb: /dev/serial/by-id/usb-%s_%s_%s-if00\n",
                 uh.name[0], uh.name[1], uh.name[2]);
        kiln_event(EV_USB, 0, 0, 1);
        break;
    }
}

static void usb_request_done(void)
{
    if (uh.req == 0) {
        uh.ep0 = uh.buf[7] ? uh.buf[7] : 8;
    } else if (uh.req == 2) {
        memcpy(uh.strings, uh.buf + 14, 3);
    } else if (uh.req == 3) {
        uh.total = lduw_le_p(uh.buf + 2);
    } else if (uh.req == 4) {
        for (int i = 0; i + 7 <= uh.got && uh.buf[i]; i += uh.buf[i]) {
            if (uh.buf[i + 1] == 5 && (uh.buf[i + 3] & 3) == 2) {
                *(uh.buf[i + 2] & 0x80 ? &uh.bulk_in : &uh.bulk_out) = uh.buf[i + 2] & 0xf;
            }
        }
    } else if (uh.req >= 5 && uh.req <= 7) {
        char *s = uh.name[uh.req - 5];
        int n = 0;
        for (int i = 2; i + 1 < uh.got && n < 63; i += 2) {
            s[n++] = uh.buf[i];
        }
        s[n] = 0;
    }
    uh.req++;
    usb_request();
}

static void usb_again(const char *why)
{
    qemu_log("kiln-adxl: usb: request %02x %02x %s\n", uh.setup[0], uh.setup[1], why);
    uh.phase = UH_ATTACHED;
    usb_kick(USB_DEBOUNCE_NS);
}

/* The wire: D+ up (the board's pull-up) or down */
static void usb_wire(void)
{
    bool up = kiln_powered() && !pin_low(0, DP_PIN);
    if (up && uh.phase == UH_OFF) {
        uh.phase = UH_ATTACHED;
        timer_mod(usb.timer, now_ns() + USB_DEBOUNCE_NS);
    } else if (!up && uh.phase != UH_OFF) {
        if (uh.phase == UH_READY) {
            qemu_log("kiln-adxl: usb: disconnected\n");
            kiln_event(EV_USB, 0, 0, 0);
        }
        uh.phase = UH_OFF;
        uh.staged = 0;
        timer_del(usb.timer);
    }
}

static void port_out(const uint8_t *data, int n)
{
    for (int i = 0; i < n; i++) {
        if (!kiln_serial_tx(data[i])) {
            qemu_chr_fe_write_all(&chr, data, n);
            return;
        }
    }
}

static void usb_host_step(void *opaque)
{
    int64_t next = 0;
    int n;
    if (uh.phase >= UH_SETUP && uh.phase < UH_READY) {
        if (now_ns() - uh.since > USB_TIMEOUT_NS) {
            usb_again("timed out");
            return;
        }
        if (uh.phase != UH_SETUP
            && usb_stalled(uh.phase == UH_DATA_IN || uh.phase == UH_STATUS_IN)) {
            if (uh.setup[0] & 0x80) {
                usb_again("stalled");
                return;
            }
            usb_request_done();         /* Linux goes on without it */
            usb_kick(USB_STEP_NS);
            return;
        }
        next = SCALE_MS;                /* NAK: again, at the latest */
    }
    switch (uh.phase) {
    case UH_ATTACHED:                   /* the reset, 10 ms of it */
        if (!(usb.cntr & (CNTR_FRES | CNTR_PDWN))) {
            memset(usb.ep, 0, sizeof(usb.ep));
            memset(usb.blocked, 0, sizeof(usb.blocked));
            usb.daddr = 0;
            usb.istr |= ISTR_RESET;
        }
        uh.phase = UH_START;
        next = 10 * SCALE_MS;
        break;
    case UH_START:
        uh.req = 0;
        uh.ep0 = 8;
        usb_request();
        next = USB_STEP_NS;
        break;
    case UH_SETUP:
        if ((usb.daddr & 0x80) && usb_packet_out(0, true, uh.setup, 8)) {
            uh.phase = !uh.want ? UH_STATUS_IN : (uh.setup[0] & 0x80) ? UH_DATA_IN : UH_DATA_OUT;
            next = USB_STEP_NS + 8 * USB_BYTE_NS;
        }
        break;
    case UH_DATA_IN: {
        uint8_t p[64];
        n = usb_packet_in(0, p, sizeof(p));
        if (n >= 0) {
            int take = MIN(n, (int)sizeof(uh.buf) - uh.got);
            memcpy(uh.buf + uh.got, p, take);
            uh.got += take;
            if (n < uh.ep0 || uh.got >= uh.want) {
                uh.phase = UH_STATUS_OUT;
            }
            next = USB_STEP_NS + n * USB_BYTE_NS;
        }
        break;
    }
    case UH_STATUS_OUT:
        if (usb_packet_out(0, false, NULL, 0)) {
            usb_request_done();
            next = USB_STEP_NS;
        }
        break;
    case UH_DATA_OUT:
        n = MIN(uh.want - uh.got, uh.ep0);
        if (usb_packet_out(0, false, uh.buf + uh.got, n)) {
            uh.got += n;
            if (uh.got >= uh.want) {
                uh.phase = UH_STATUS_IN;
            }
            next = USB_STEP_NS + n * USB_BYTE_NS;
        }
        break;
    case UH_STATUS_IN: {
        uint8_t p[64];
        if (usb_packet_in(0, p, sizeof(p)) >= 0) {
            usb_request_done();
            next = USB_STEP_NS;
        }
        break;
    }
    case UH_READY: {
        uint8_t p[BULK_SIZE];
        n = usb_packet_in(uh.bulk_in, p, sizeof(p));
        if (n >= 0) {
            port_out(p, n);
            next = USB_STEP_NS + n * USB_BYTE_NS;
        }
        uh.staged += kiln_serial_rx_take(uh.stage + uh.staged, sizeof(uh.stage) - uh.staged);
        n = MIN(uh.staged, BULK_SIZE);
        if (n && usb_packet_out(uh.bulk_out, false, uh.stage, n)) {
            memmove(uh.stage, uh.stage + n, uh.staged - n);
            uh.staged -= n;
            next = MAX(next, USB_STEP_NS + n * USB_BYTE_NS);
            if (!KB) {
                qemu_chr_fe_accept_input(&chr);
            }
        }
        break;
    }
    }
    if (next) {
        usb_kick(next);
    }
    usb_update();
}

/* The port's bytes to the board: natively from the chardev; over the bridge
 * the host takes them itself, told when to look */
static int port_can_receive(void *opaque)
{
    return uh.phase == UH_READY ? sizeof(uh.stage) - uh.staged : 0;
}

static void port_receive(void *opaque, const uint8_t *buf, int size)
{
    memcpy(uh.stage + uh.staged, buf, size);
    uh.staged += size;
    usb_kick(USB_STEP_NS);
}

static int bridge_can_receive(void)
{
    if (uh.phase == UH_READY) {
        usb_kick(0);
    } else {
        uint8_t lost[64];               /* no port: nothing waits for it */
        while (kiln_serial_rx_take(lost, sizeof(lost))) {
        }
    }
    return 0;
}

static void bridge_receive(uint8_t ch)
{
}

/****************************************************************
 * The independent watchdog (40 kHz LSI): a reset when it isn't fed
 ****************************************************************/

static MemoryRegion iwdg_mr;
static QEMUTimer *iwdg_timer;
static uint32_t iwdg_pr, iwdg_rlr = 0xfff;
static bool iwdg_running;

static void iwdg_expired(void *opaque)
{
    qemu_log("kiln-adxl: the watchdog wasn't fed: reset\n");
    qemu_system_reset_request(SHUTDOWN_CAUSE_GUEST_RESET);
}

static uint64_t iwdg_read(void *opaque, hwaddr off, unsigned size)
{
    return off == 0x04 ? iwdg_pr : off == 0x08 ? iwdg_rlr : 0;
}

static void iwdg_write(void *opaque, hwaddr off, uint64_t val, unsigned size)
{
    if (off == 0x00) {
        iwdg_running |= val == 0xcccc;
        if (iwdg_running && (val == 0xcccc || val == 0xaaaa)) {
            uint64_t ticks = (uint64_t)(iwdg_rlr + 1) * (4u << MIN(iwdg_pr, 6u));
            timer_mod(iwdg_timer, now_ns() + muldiv64(ticks, NANOSECONDS_PER_SECOND, 40000));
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
 * Reset and the machine
 ****************************************************************/

/* The host's inputs: the acceleration */
static void adxl_value(int unit, int index, uint32_t value)
{
    if (unit == 0 && index < 3) {
        acc_catch_up();                 /* up to now as it was */
        acc.accel[index] = (int32_t)value;
    }
}

static void adxl_reset(void *opaque)
{
    flash_save(NULL);
    timer_del(flash_timer);
    g_hash_table_remove_all(regs);
    store_set(RCC_BASE, 0x83);          /* HSI on */
    for (int p = 0; p < NPORTS; p++) {
        gpio[p].cr[0] = gpio[p].cr[1] = 0x44444444;     /* floating inputs */
        gpio[p].odr = 0;
    }
    spi_cr1 = spi_cr2 = 0;
    spi_rxne = false;
    fpec_acr = 0x30;
    fpec_sr = 0;
    fpec_cr = CR_LOCK;
    fpec_ar = 0;
    fpec_key = 0;
    memset(usb.ep, 0, sizeof(usb.ep));
    memset(usb.blocked, 0, sizeof(usb.blocked));
    usb.cntr = CNTR_FRES | CNTR_PDWN;
    usb.istr = usb.daddr = usb.btable = 0;
    usb_update();
    timer_del(iwdg_timer);
    iwdg_running = false;
    iwdg_pr = 0;
    iwdg_rlr = 0xfff;
    dwt_ctrl = 0;
    dwt_base_ns = now_ns();
    acc_select(false);                  /* the chip itself has no reset line */
    if (!kiln_powered()) {
        acc_power_on();
    }
    usb_wire();
    kiln_event(EV_RESET, 0, 0, 0);
}

static void add_io(MemoryRegion *mr, const MemoryRegionOps *ops, void *opaque,
                   const char *name, hwaddr base, uint64_t size)
{
    memory_region_init_io(mr, NULL, ops, opaque, name, size);
    memory_region_add_subregion_overlap(get_system_memory(), base, mr, 1);
}

static void adxl_init(MachineState *machine)
{
    MemoryRegion *sys = get_system_memory();
    Clock *cpuclk = clock_new(OBJECT(machine), "CPUCLK");
    Clock *refclk = clock_new(OBJECT(machine), "REFCLK");
    clock_set_hz(cpuclk, CPU_HZ);
    clock_set_hz(refclk, CPU_HZ / 8);

    memory_region_init_rom_device(&flash, NULL, &flash_dev_ops, NULL, "adxl.flash",
                                  FLASH_SIZE, &error_fatal);
    memory_region_add_subregion(sys, FLASH_BASE, &flash);
    memory_region_init_alias(&flash_alias, NULL, "adxl.flash.alias", &flash, 0, FLASH_SIZE);
    memory_region_add_subregion(sys, 0, &flash_alias);
    memory_region_init_ram(&sram, NULL, "adxl.sram", SRAM_SIZE, &error_fatal);
    memory_region_add_subregion(sys, SRAM_BASE, &sram);

    memory_region_init_rom(&sysmem, NULL, "adxl.sysmem", SYSMEM_SIZE, &error_fatal);
    memory_region_add_subregion(sys, SYSMEM_BASE, &sysmem);
    uint8_t *sm = memory_region_get_ram_ptr(&sysmem);
    memset(sm, 0xff, SYSMEM_SIZE);
    /* without its supply: cpsie i; wfi; cpsid i; b (kiln_common.c) */
    stw_le_p(sm + OFF_LOOP, 0xb662);
    stw_le_p(sm + OFF_LOOP + 2, 0xbf30);
    stw_le_p(sm + OFF_LOOP + 4, 0xb672);
    stw_le_p(sm + OFF_LOOP + 6, 0xe7fb);
    /* flash and SRAM sizes (KiB) in one word, as this clone has them; the
     * unique ID, the USB serial number */
    stl_le_p(sm + 0x7e0, (SRAM_SIZE / KiB) << 16 | FLASH_SIZE / KiB);
    static const uint8_t uid[12] = { 0x45, 0xaf, 0x31, 0x33, 0x36, 0x34,
                                     0x0f, 0x00, 0x36, 0x34, 0x32, 0x31 };
    memcpy(sm + 0x7e8, uid, sizeof(uid));
    /* the option bytes: read protection on (bb 44), the rest erased */
    memory_region_init_rom(&optbytes, NULL, "adxl.optbytes", OPTB_SIZE, &error_fatal);
    memory_region_add_subregion(sys, OPTB_BASE, &optbytes);
    uint8_t *ob = memory_region_get_ram_ptr(&optbytes);
    memset(ob, 0xff, OPTB_SIZE);
    ob[0] = 0xbb;
    ob[1] = 0x44;

    regs = g_hash_table_new(g_direct_hash, g_direct_equal);
    memory_region_init_io(&periph_mr, NULL, &periph_ops, NULL, "adxl.periph", PERIPH_SIZE);
    memory_region_add_subregion_overlap(sys, PERIPH_BASE, &periph_mr, -1);
    add_io(&rcc_mr, &rcc_ops, NULL, "adxl.rcc", RCC_BASE, 0x400);
    add_io(&fpec_mr, &fpec_ops, NULL, "adxl.fpec", FPEC_BASE, 0x400);
    add_io(&iwdg_mr, &iwdg_ops, NULL, "adxl.iwdg", IWDG_BASE, 0x400);
    add_io(&spi_mr, &spi_ops, NULL, "adxl.spi1", SPI1_BASE, 0x400);
    add_io(&usb.mr, &usb_ops, NULL, "adxl.usb", USB_REGS, 0x400);
    add_io(&usb.pma_mr, &pma_ops, NULL, "adxl.usb.pma", USB_PMA, 0x400);
    for (int p = 0; p < NPORTS; p++) {
        add_io(&gpio[p].mr, &gpio_ops, (void *)(uintptr_t)p, "adxl.gpio",
               GPIO_BASE + 0x400 * p, 0x400);
    }
    iwdg_timer = timer_new_ns(QEMU_CLOCK_VIRTUAL, iwdg_expired, NULL);
    flash_timer = timer_new_ns(QEMU_CLOCK_VIRTUAL, flash_save, NULL);
    usb.timer = timer_new_ns(QEMU_CLOCK_VIRTUAL, usb_host_step, NULL);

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
    memory_region_init_io(&dwt_mr, NULL, &dwt_ops, NULL, "adxl.dwt", 0x1000);
    /* a clock read: no BQL (needs qemu patch 0013) */
    memory_region_enable_lockless_io(&dwt_mr);
    memory_region_add_subregion_overlap(&armv7m.container, DWT_BASE, &dwt_mr, 0);
    usb.irq = qdev_get_gpio_in(dev, USB_LP_IRQ);
    acc_power_on();

    static const KilnHostHooks hooks = { .value = adxl_value };
    kiln_common_init(&hooks);
    qemu_register_reset(adxl_reset, NULL);
    if (KB) {
        kiln_serial_attach(bridge_can_receive, bridge_receive, 921600);
    } else {
        qemu_chr_fe_init(&chr, serial_hd(0), &error_fatal);
        qemu_chr_fe_set_handlers(&chr, port_can_receive, port_receive,
                                 NULL, NULL, NULL, NULL, true);
    }

    /* the whole flash: from its file, or -kernel (then a reset undoes what
     * was written) */
    armv7m_load_kernel(armv7m.cpu, machine->kernel_filename, FLASH_BASE, FLASH_SIZE);
    if (flash_file && *flash_file) {
        flash_fd = open(flash_file, O_RDWR);
        memset(flash_mem(), 0xff, FLASH_SIZE);
        if (flash_fd < 0 || pread(flash_fd, flash_mem(), FLASH_SIZE, 0) <= 0) {
            error_report("kiln-adxl: %s: %s", flash_file, strerror(errno));
            exit(1);
        }
    }
    kiln_power_register(SYSMEM_BASE + OFF_LOOP);
}

static void adxl_machine_init(MachineClass *mc)
{
    static const char * const valid_cpu_types[] = { ARM_CPU_TYPE_NAME("cortex-m4"), NULL };
    mc->desc = "Kiln simulator: FLSun V400 accelerometer board (STM32F103 clone, ADXL345, USB)";
    object_class_property_add_str(OBJECT_CLASS(mc), "flash", machine_get_flash,
                                  machine_set_flash);
    mc->init = adxl_init;
    mc->valid_cpu_types = valid_cpu_types;
    mc->default_ram_size = 0;
}
DEFINE_MACHINE_ARM("kiln-flsun-v400-adxl", adxl_machine_init)
