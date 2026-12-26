/* SPDX-License-Identifier: GPL-3.0-or-later
 * Kiln simulator: the emulated Sovol M1D's GPU, for its own screen program
 * (Qt's eglfs_mali on the printer's framebuffer). In place of the printer's
 * libmali.so.0: EGL and GLES 2 are Mesa's software renderer (build.sh, in
 * /usr/lib/kiln-gpu); a window is an offscreen surface, and each frame is
 * copied to /dev/fb0's hidden half and shown by a pan, as the Mali driver
 * does.
 *
 * This file may be distributed under the terms of the GNU GPLv3 license.
 */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <fcntl.h>
#include <linux/fb.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <unistd.h>
#define EGL_EGLEXT_PROTOTYPES
#include <EGL/egl.h>
#include <EGL/eglext.h>
#include <GLES2/gl2.h>
#include <GLES2/gl2ext.h>

#define DIR "/usr/lib/kiln-gpu"

struct fbdev_window { unsigned short width, height; };

static void *mesa;
static EGLDisplay display;
static struct { EGLSurface s; int w, h; } win;
static struct { int fd; struct fb_var_screeninfo v; struct fb_fix_screeninfo f; char *mem; } fb = { -1 };

static void *sym(const char *name)
{
    if (!mesa) {
        setenv("__EGL_VENDOR_LIBRARY_FILENAMES", DIR "/50_mesa.json", 1);
        setenv("LIBGL_DRIVERS_PATH", DIR "/dri", 1);
        setenv("LIBGL_ALWAYS_SOFTWARE", "1", 1);
        mesa = dlopen(DIR "/libEGL.so.1", RTLD_NOW | RTLD_LOCAL);
        if (!mesa) {
            fprintf(stderr, "kiln-gpu: %s\n", dlerror());
            abort();
        }
    }
    void *p = dlsym(mesa, name);
    if (!p) {
        fprintf(stderr, "kiln-gpu: no %s\n", name);
        abort();
    }
    return p;
}

#define PASS(ret, name, params, args)                       \
    EGLAPI ret EGLAPIENTRY name params                      \
    {                                                       \
        static ret (*f) params;                             \
        if (!f)                                             \
            f = sym(#name);                                 \
        return f args;                                      \
    }

PASS(EGLBoolean, eglBindAPI, (EGLenum a), (a))
PASS(EGLContext, eglCreateContext, (EGLDisplay d, EGLConfig c, EGLContext s, const EGLint *a), (d, c, s, a))
PASS(EGLSurface, eglCreatePbufferSurface, (EGLDisplay d, EGLConfig c, const EGLint *a), (d, c, a))
PASS(EGLBoolean, eglDestroyContext, (EGLDisplay d, EGLContext c), (d, c))
PASS(EGLContext, eglGetCurrentContext, (void), ())
PASS(EGLDisplay, eglGetCurrentDisplay, (void), ())
PASS(EGLSurface, eglGetCurrentSurface, (EGLint r), (r))
PASS(EGLint, eglGetError, (void), ())
PASS(EGLBoolean, eglInitialize, (EGLDisplay d, EGLint *a, EGLint *b), (d, a, b))
PASS(EGLBoolean, eglMakeCurrent, (EGLDisplay d, EGLSurface a, EGLSurface b, EGLContext c), (d, a, b, c))
PASS(EGLBoolean, eglQueryContext, (EGLDisplay d, EGLContext c, EGLint a, EGLint *v), (d, c, a, v))
PASS(EGLBoolean, eglQuerySurface, (EGLDisplay d, EGLSurface s, EGLint a, EGLint *v), (d, s, a, v))
PASS(const char *, eglQueryString, (EGLDisplay d, EGLint n), (d, n))
PASS(EGLBoolean, eglTerminate, (EGLDisplay d), (d))
PASS(EGLBoolean, eglReleaseThread, (void), ())
PASS(EGLBoolean, eglWaitGL, (void), ())
PASS(EGLBoolean, eglWaitNative, (EGLint e), (e))
PASS(EGLBoolean, eglGetConfigs, (EGLDisplay d, EGLConfig *c, EGLint n, EGLint *m), (d, c, n, m))

EGLAPI EGLDisplay EGLAPIENTRY eglGetDisplay(EGLNativeDisplayType id)
{
    if (!display) {
        PFNEGLGETPLATFORMDISPLAYEXTPROC get;
        __eglMustCastToProperFunctionPointerType (*addr)(const char *) = sym("eglGetProcAddress");
        get = (PFNEGLGETPLATFORMDISPLAYEXTPROC)addr("eglGetPlatformDisplayEXT");
        display = get(EGL_PLATFORM_SURFACELESS_MESA, EGL_DEFAULT_DISPLAY, NULL);
    }
    return display;
}

/* a config for a window is one for an offscreen surface */
EGLAPI EGLBoolean EGLAPIENTRY eglChooseConfig(EGLDisplay d, const EGLint *a, EGLConfig *c, EGLint n, EGLint *m)
{
    static EGLBoolean (*f)(EGLDisplay, const EGLint *, EGLConfig *, EGLint, EGLint *);
    EGLint b[65];
    int i = 0;
    if (!f)
        f = sym("eglChooseConfig");
    for (; a && a[i] != EGL_NONE && i < 62; i += 2) {
        b[i] = a[i];
        b[i + 1] = a[i + 1];
        if (a[i] == EGL_SURFACE_TYPE && (a[i + 1] & EGL_WINDOW_BIT))
            b[i + 1] = (a[i + 1] & ~EGL_WINDOW_BIT) | EGL_PBUFFER_BIT;
    }
    b[i] = EGL_NONE;
    return f(d, b, c, n, m);
}

EGLAPI EGLBoolean EGLAPIENTRY eglGetConfigAttrib(EGLDisplay d, EGLConfig c, EGLint a, EGLint *v)
{
    static EGLBoolean (*f)(EGLDisplay, EGLConfig, EGLint, EGLint *);
    if (!f)
        f = sym("eglGetConfigAttrib");
    EGLBoolean r = f(d, c, a, v);
    if (r && a == EGL_SURFACE_TYPE && (*v & EGL_PBUFFER_BIT))
        *v |= EGL_WINDOW_BIT;
    return r;
}

EGLAPI EGLSurface EGLAPIENTRY eglCreateWindowSurface(EGLDisplay d, EGLConfig c, EGLNativeWindowType w, const EGLint *a)
{
    const struct fbdev_window *n = (const struct fbdev_window *)w;
    if (fb.fd < 0) {
        fb.fd = open("/dev/fb0", O_RDWR | O_CLOEXEC);
        if (fb.fd < 0 || ioctl(fb.fd, FBIOGET_VSCREENINFO, &fb.v) || ioctl(fb.fd, FBIOGET_FSCREENINFO, &fb.f)) {
            perror("kiln-gpu: /dev/fb0");
            return EGL_NO_SURFACE;
        }
        fb.mem = mmap(NULL, fb.f.smem_len, PROT_READ | PROT_WRITE, MAP_SHARED, fb.fd, 0);
        if (fb.mem == MAP_FAILED) {
            perror("kiln-gpu: /dev/fb0");
            return EGL_NO_SURFACE;
        }
    }
    win.w = n && n->width ? n->width : fb.v.xres;
    win.h = n && n->height ? n->height : fb.v.yres;
    EGLint size[] = { EGL_WIDTH, win.w, EGL_HEIGHT, win.h, EGL_NONE };
    win.s = eglCreatePbufferSurface(d, c, size);
    return win.s;
}

EGLAPI EGLBoolean EGLAPIENTRY eglDestroySurface(EGLDisplay d, EGLSurface s)
{
    static EGLBoolean (*f)(EGLDisplay, EGLSurface);
    if (!f)
        f = sym("eglDestroySurface");
    if (s == win.s)
        win.s = EGL_NO_SURFACE;
    return f(d, s);
}

EGLAPI EGLBoolean EGLAPIENTRY eglSwapInterval(EGLDisplay d, EGLint i)
{
    return EGL_TRUE;
}

EGLAPI EGLBoolean EGLAPIENTRY eglSwapBuffers(EGLDisplay d, EGLSurface s)
{
    static char *row;
    GLint old = 0, pack = 4;
    if (s != win.s || !fb.mem)
        return EGL_TRUE;
    int w = win.w < (int)fb.v.xres ? win.w : (int)fb.v.xres;
    int h = win.h < (int)fb.v.yres ? win.h : (int)fb.v.yres;
    int back = fb.v.yoffset ? 0 : fb.v.yres;
    if (!row)
        row = malloc(win.w * win.h * 4);
    glGetIntegerv(GL_FRAMEBUFFER_BINDING, &old);
    glGetIntegerv(GL_PACK_ALIGNMENT, &pack);
    glBindFramebuffer(GL_FRAMEBUFFER, 0);
    glPixelStorei(GL_PACK_ALIGNMENT, 4);
    glReadPixels(0, 0, win.w, win.h, GL_BGRA_EXT, GL_UNSIGNED_BYTE, row);
    glPixelStorei(GL_PACK_ALIGNMENT, pack);
    glBindFramebuffer(GL_FRAMEBUFFER, old);
    for (int y = 0; y < h; y++)
        memcpy(fb.mem + (size_t)(back + y) * fb.f.line_length, row + (size_t)(win.h - 1 - y) * win.w * 4, w * 4);
    fb.v.yoffset = back;
    ioctl(fb.fd, FBIOPAN_DISPLAY, &fb.v);
    return EGL_TRUE;
}

EGLAPI __eglMustCastToProperFunctionPointerType EGLAPIENTRY eglGetProcAddress(const char *name)
{
    static __eglMustCastToProperFunctionPointerType (*f)(const char *);
    if (!f)
        f = sym("eglGetProcAddress");
    return f(name);
}
