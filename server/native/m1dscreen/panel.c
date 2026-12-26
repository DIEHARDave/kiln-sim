/* SPDX-License-Identifier: GPL-3.0-or-later
 * Kiln simulator: the emulated Sovol M1D's display and touch drivers, for
 * the printer's own programs (/etc/ld.so.preload in m1dscreen.sh's root).
 * /dev/fb0 is a file (m1dpanel.py shows it) and /dev/input/event4 a pipe
 * (m1dpanel.py's touches); what a driver answers to ioctl() is here. The
 * numbers are a real M1D's: 480x854, two pages, 32 bits, and a gt9xx_ts
 * without slots.
 *
 * This file may be distributed under the terms of the GNU GPLv3 license.
 */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <linux/fb.h>
#include <linux/input.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/syscall.h>
#include <unistd.h>

#define W 480
#define H 854
#define PAGES 2
#define MEM (W * H * PAGES * 4)
/* after the picture, what the panel shows of it (m1dpanel.py reads it) */
struct shown { unsigned int yoffset, frames, porth, blank; };
/* the SoC's port H data register: pin 3 is the backlight (/bin/lcd_bl_ctrl
 * sets it through the register driver, /sys/class/sunxi_dump) */
#define PORTH 0x0300B10C

static int real(int fd, unsigned long req, void *arg)
{
    return syscall(SYS_ioctl, fd, req, arg);
}

static int fb_ioctl(int fd, unsigned long req, void *arg)
{
    struct shown s = { 0 };
    pread(fd, &s, sizeof(s), MEM);
    switch (req) {
    case FBIOGET_VSCREENINFO: {
        struct fb_var_screeninfo *v = arg;
        memset(v, 0, sizeof(*v));
        v->xres = v->xres_virtual = W;
        v->yres = H;
        v->yres_virtual = H * PAGES;
        v->yoffset = s.yoffset;
        v->bits_per_pixel = 32;
        v->blue = (struct fb_bitfield){ 0, 8, 0 };
        v->green = (struct fb_bitfield){ 8, 8, 0 };
        v->red = (struct fb_bitfield){ 16, 8, 0 };
        v->transp = (struct fb_bitfield){ 24, 8, 0 };
        v->width = 62;
        v->height = 110;
        return 0;
    }
    case FBIOGET_FSCREENINFO: {
        struct fb_fix_screeninfo *f = arg;
        memset(f, 0, sizeof(*f));
        f->smem_len = MEM;
        f->type = FB_TYPE_PACKED_PIXELS;
        f->visual = FB_VISUAL_TRUECOLOR;
        f->xpanstep = f->ypanstep = 1;
        f->line_length = W * 4;
        return 0;
    }
    case FBIOPUT_VSCREENINFO:
    case FBIOPAN_DISPLAY: {
        const struct fb_var_screeninfo *v = arg;
        if (v->yoffset > H * (PAGES - 1)) {
            errno = EINVAL;
            return -1;
        }
        s.yoffset = v->yoffset;
        s.frames++;
        pwrite(fd, &s, 8, MEM);
        return 0;
    }
    case FBIOBLANK:
        s.blank = (unsigned long)arg != 0;
        pwrite(fd, &s.blank, 4, MEM + 12);
        return 0;
    }
    errno = ENOTTY;
    return -1;
}

static void bit(unsigned char *b, int len, int n)
{
    if (n / 8 < len)
        b[n / 8] |= 1 << (n % 8);
}

static int text(void *arg, int len, const char *s)
{
    int n = strlen(s) + 1;
    if (n > len)
        n = len;
    memcpy(arg, s, n);
    return n;
}

static int touch_ioctl(unsigned long req, void *arg)
{
    int nr = _IOC_NR(req), len = _IOC_SIZE(req);
    if (req == EVIOCGVERSION) {
        *(int *)arg = EV_VERSION;
        return 0;
    }
    if (req == EVIOCGID) {
        *(struct input_id *)arg = (struct input_id){ 0x18, 0xdead, 0xbeef, 0x28bb };
        return 0;
    }
    if (req == EVIOCGRAB)
        return 0;
    if (_IOC_DIR(req) == _IOC_READ) {
        if (nr == _IOC_NR(EVIOCGNAME(0)))
            return text(arg, len, "gt9xx_ts");
        if (nr == _IOC_NR(EVIOCGPHYS(0)))
            return text(arg, len, "input/goodix-ts");
        if (nr == _IOC_NR(EVIOCGPROP(0)) || nr == _IOC_NR(EVIOCGKEY(0))
            || (nr >= 0x20 && nr < 0x20 + EV_CNT)) {
            memset(arg, 0, len);
            if (nr == _IOC_NR(EVIOCGPROP(0)))
                bit(arg, len, INPUT_PROP_DIRECT);
            if (nr == 0x20) {
                bit(arg, len, EV_SYN);
                bit(arg, len, EV_KEY);
                bit(arg, len, EV_ABS);
            } else if (nr == 0x20 + EV_KEY)
                bit(arg, len, BTN_TOUCH);
            else if (nr == 0x20 + EV_ABS) {
                bit(arg, len, ABS_MT_TOUCH_MAJOR);
                bit(arg, len, ABS_MT_WIDTH_MAJOR);
                bit(arg, len, ABS_MT_POSITION_X);
                bit(arg, len, ABS_MT_POSITION_Y);
                bit(arg, len, ABS_MT_TRACKING_ID);
            }
            return len;
        }
        if (nr >= 0x40 && nr < 0x40 + ABS_CNT) {
            struct input_absinfo a = { 0 };
            a.maximum = nr - 0x40 == ABS_MT_POSITION_X ? W
                        : nr - 0x40 == ABS_MT_POSITION_Y ? H : 255;
            memcpy(arg, &a, sizeof(a));
            return 0;
        }
    }
    errno = EINVAL;
    return -1;
}

int ioctl(int fd, unsigned long req, ...)
{
    va_list ap;
    void *arg;
    va_start(ap, req);
    arg = va_arg(ap, void *);
    va_end(ap);
    req &= 0xffffffff;
    if (_IOC_TYPE(req) == 'F')
        return fb_ioctl(fd, req, arg);
    if (_IOC_TYPE(req) == 'E')
        return touch_ioctl(req, arg);
    return real(fd, req, arg);
}

/* the register driver's files: an address written to "dump" is the register
 * read there next; "ADDRESS VALUE" written to "write" sets it */
static unsigned long selected;

static ssize_t reg_write(void *write, const char *buf, size_t n)
{
    char line[64], *value;
    size_t len = n < sizeof(line) - 1 ? n : sizeof(line) - 1;
    memcpy(line, buf, len);
    line[len] = 0;
    unsigned long addr = strtoul(line, &value, 16);
    if (!write)
        selected = addr;
    else if (addr == PORTH) {
        unsigned int v = strtoul(value, NULL, 16);
        int fd = open("/dev/fb0", O_RDWR | O_CLOEXEC);
        pwrite(fd, &v, 4, MEM + 8);
        close(fd);
    }
    return n;
}

static ssize_t reg_read(void *write, char *buf, size_t n)
{
    unsigned int v = 0;
    char line[16];
    if (write || !selected)
        return 0;
    if (selected == PORTH) {
        int fd = open("/dev/fb0", O_RDONLY | O_CLOEXEC);
        pread(fd, &v, 4, MEM + 8);
        close(fd);
    }
    selected = 0;
    int len = snprintf(line, sizeof(line), "0x%08x\n", v);
    if ((size_t)len > n)
        len = n;
    memcpy(buf, line, len);
    return len;
}

FILE *fopen(const char *path, const char *mode)
{
    static FILE *(*next)(const char *, const char *);
    static const char regs[] = "/sys/class/sunxi_dump/";
    if (!strncmp(path, regs, sizeof(regs) - 1)) {
        const char *name = path + sizeof(regs) - 1;
        cookie_io_functions_t f = { .read = reg_read, .write = reg_write };
        if (!strcmp(name, "dump") || !strcmp(name, "write"))
            return fopencookie(*name == 'w' ? (void *)regs : NULL, mode, f);
    }
    if (!next)
        next = dlsym(RTLD_NEXT, "fopen");
    return next(path, mode);
}
