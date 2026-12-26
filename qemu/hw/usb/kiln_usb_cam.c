/*
 * Kiln simulator: the Sovol M1D's two USB cameras (UVC, MJPEG).
 *
 *   usb-m1d-webcam   0c45:6360, the one on the frame
 *   usb-m1d-nozzle   05a3:9230, the one that looks up at a nozzle
 *
 * The pictures come from the host: frames=DIR holds one JPEG for each size
 * (DIR/1280x720.jpg), replaced as a whole. While a program streams, DIR/want
 * says the size. Without a file, no frame is sent: a camera that hangs.
 *
 * Differs from the real ones: the stream is a bulk endpoint (theirs is
 * isochronous), only MJPEG (they have YUYV too), always 30 frames a second
 * at most, and no picture controls.
 *
 * This file may be distributed under the terms of the GNU GPL v2 or later.
 * SPDX-License-Identifier: GPL-2.0-or-later
 */

#include "qemu/osdep.h"
#include "qapi/error.h"
#include "qemu/module.h"
#include "qemu/timer.h"
#include "hw/core/qdev-properties.h"
#include "hw/usb/usb.h"
#include "desc.h"

#define TYPE_KILN_CAM "usb-m1d-camera"
OBJECT_DECLARE_SIMPLE_TYPE(CamState, KILN_CAM)

#define USB_CLASS_VIDEO 0x0e
#define PAYLOAD 16384
#define HEADER 2
#define INTERVAL 333333         /* 100 ns */

typedef struct {
    uint16_t w, h;
} Size;

struct CamState {
    USBDevice dev;
    char *frames;
    USBEndpoint *in;
    uint8_t probe[26];
    int size;                   /* its place in the sizes */
    bool streaming;
    uint8_t *frame;             /* the picture going out */
    gsize len, at;
    uint8_t payload[HEADER];
    unsigned left, headed;      /* of this payload; of its header sent */
    bool open, fid;
    int64_t next;
    QEMUTimer *timer;
};

enum { STR_MANUFACTURER = 1, STR_PRODUCT, STR_SERIAL };

static const USBDescStrings strings_webcam = {
    [STR_MANUFACTURER] = "Sonix Technology Co., Ltd.",
    [STR_PRODUCT] = "USB 2.0 Camera", [STR_SERIAL] = "SN0001",
};
static const USBDescStrings strings_nozzle = {
    [STR_MANUFACTURER] = "STJC-260720-H", [STR_PRODUCT] = "Integrated Camera",
};

static const Size sizes_webcam[] = { { 1280, 720 }, { 1920, 1080 }, { 1024, 768 }, { 800, 600 }, { 640, 480 } };
static const Size sizes_nozzle[] = { { 1280, 720 }, { 960, 720 }, { 1024, 576 }, { 864, 480 }, { 800, 600 },
                                     { 640, 480 }, { 544, 288 }, { 432, 240 }, { 320, 240 }, { 160, 120 } };

#define LE16(v) (v) & 0xff, (v) >> 8
#define LE32(v) (v) & 0xff, ((v) >> 8) & 0xff, ((v) >> 16) & 0xff, ((v) >> 24) & 0xff
#define FRAME(n, w, h)                                                          \
    { .data = (uint8_t[]) { 30, 0x24, 0x07, n, 0, LE16(w), LE16(h),             \
                            LE32(w * h * 8u), LE32(w * h * 480u), LE32(w * h * 2u), \
                            LE32(INTERVAL), 1, LE32(INTERVAL) } }

static const USBDescIface iface_control = {
    .bInterfaceNumber = 0, .bNumEndpoints = 1,
    .bInterfaceClass = USB_CLASS_VIDEO, .bInterfaceSubClass = 1,
    .ndesc = 4,
    .descs = (USBDescOther[]) {
        { .data = (uint8_t[]) { 13, 0x24, 0x01, LE16(0x0100), LE16(13 + 18 + 11 + 9), LE32(48000000), 1, 1 } },
        { .data = (uint8_t[]) { 18, 0x24, 0x02, 1, LE16(0x0201), 0, 0, 0, 0, 0, 0, 0, 0, 3, 0, 0, 0 } },
        { .data = (uint8_t[]) { 11, 0x24, 0x05, 2, 1, 0, 0, 2, 0, 0, 0 } },
        { .data = (uint8_t[]) { 9, 0x24, 0x03, 3, LE16(0x0101), 0, 2, 0 } },
    },
    .eps = (USBDescEndpoint[]) {
        { .bEndpointAddress = 0x83, .bmAttributes = USB_ENDPOINT_XFER_INT, .wMaxPacketSize = 16, .bInterval = 6 },
    },
};

#define STREAM_EPS (USBDescEndpoint[]) {                                        \
        { .bEndpointAddress = 0x81, .bmAttributes = USB_ENDPOINT_XFER_BULK, .wMaxPacketSize = 512 } }
#define STREAM_HEAD(nsizes)                                                     \
    { .data = (uint8_t[]) { 14, 0x24, 0x01, 1, LE16(14 + 11 + 30 * nsizes + 6), 0x81, 0, 3, 0, 0, 0, 1, 0 } }, \
    { .data = (uint8_t[]) { 11, 0x24, 0x06, 1, nsizes, 1, 1, 0, 0, 0, 0 } }
#define COLOR { .data = (uint8_t[]) { 6, 0x24, 0x0d, 1, 1, 4 } }

static const USBDescIface ifaces_webcam[] = {
    {
        .bInterfaceNumber = 1, .bNumEndpoints = 1,
        .bInterfaceClass = USB_CLASS_VIDEO, .bInterfaceSubClass = 2, .ndesc = 8,
        .descs = (USBDescOther[]) {
            STREAM_HEAD(5), FRAME(1, 1280, 720), FRAME(2, 1920, 1080), FRAME(3, 1024, 768),
            FRAME(4, 800, 600), FRAME(5, 640, 480), COLOR,
        },
        .eps = STREAM_EPS,
    },
};
static const USBDescIface ifaces_nozzle[] = {
    {
        .bInterfaceNumber = 1, .bNumEndpoints = 1,
        .bInterfaceClass = USB_CLASS_VIDEO, .bInterfaceSubClass = 2, .ndesc = 13,
        .descs = (USBDescOther[]) {
            STREAM_HEAD(10), FRAME(1, 1280, 720), FRAME(2, 960, 720), FRAME(3, 1024, 576),
            FRAME(4, 864, 480), FRAME(5, 800, 600), FRAME(6, 640, 480), FRAME(7, 544, 288),
            FRAME(8, 432, 240), FRAME(9, 320, 240), FRAME(10, 160, 120), COLOR,
        },
        .eps = STREAM_EPS,
    },
};

#define DEVICE_DESC(stream) {                                                   \
    .bcdUSB = 0x0200, .bDeviceClass = 0xef, .bDeviceSubClass = 2, .bDeviceProtocol = 1, \
    .bMaxPacketSize0 = 64, .bNumConfigurations = 1,                             \
    .confs = (USBDescConfig[]) { {                                              \
        .bNumInterfaces = 2, .bConfigurationValue = 1,                          \
        .bmAttributes = USB_CFG_ATT_ONE, .bMaxPower = 250,                      \
        .nif_groups = 1,                                                        \
        .if_groups = (USBDescIfaceAssoc[]) { {                                  \
            .bFirstInterface = 0, .bInterfaceCount = 2,                         \
            .bFunctionClass = USB_CLASS_VIDEO, .bFunctionSubClass = 3,          \
            .nif = 1, .ifs = &iface_control } },                                \
        .nif = 1, .ifs = stream } } }

static const USBDescDevice device_webcam = DEVICE_DESC(ifaces_webcam);
static const USBDescDevice device_nozzle = DEVICE_DESC(ifaces_nozzle);

static const USBDesc desc_webcam = {
    .id = { .idVendor = 0x0c45, .idProduct = 0x6360, .bcdDevice = 0x0100,
            .iManufacturer = STR_MANUFACTURER, .iProduct = STR_PRODUCT, .iSerialNumber = STR_SERIAL },
    .full = &device_webcam, .high = &device_webcam, .str = strings_webcam,
};
static const USBDesc desc_nozzle = {
    .id = { .idVendor = 0x05a3, .idProduct = 0x9230, .bcdDevice = 0x0720,
            .iManufacturer = STR_MANUFACTURER, .iProduct = STR_PRODUCT },
    .full = &device_nozzle, .high = &device_nozzle, .str = strings_nozzle,
};

static const Size *sizes(CamState *s, int *n)
{
    bool nozzle = usb_device_get_usb_desc(&s->dev) == &desc_nozzle;
    *n = nozzle ? ARRAY_SIZE(sizes_nozzle) : ARRAY_SIZE(sizes_webcam);
    return nozzle ? sizes_nozzle : sizes_webcam;
}

/* the settings a driver asks for, made ones the camera has */
static void probe_fit(CamState *s)
{
    int n;
    const Size *z = sizes(s, &n);
    uint8_t *c = s->probe;
    c[2] = 1;
    if (c[3] < 1 || c[3] > n) {
        c[3] = 1;
    }
    s->size = c[3] - 1;
    stl_le_p(c + 4, INTERVAL);
    memset(c + 8, 0, 10);
    stl_le_p(c + 18, z[s->size].w * z[s->size].h * 2u);
    stl_le_p(c + 22, PAYLOAD);
}

static void stream(CamState *s, bool on)
{
    int n;
    const Size *z = &sizes(s, &n)[s->size];
    g_autofree char *want = g_strdup_printf("%s/want", s->frames ? s->frames : ".");
    g_autofree char *text = g_strdup_printf("%dx%d\n", z->w, z->h);
    s->streaming = on;
    g_clear_pointer(&s->frame, g_free);
    s->left = s->headed = 0;
    s->open = false;
    timer_del(s->timer);
    if (!s->frames) {
        return;
    }
    if (on) {
        g_file_set_contents(want, text, -1, NULL);
        s->next = qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL);
    } else {
        unlink(want);
    }
}

static bool next_frame(CamState *s)
{
    int n;
    const Size *z = &sizes(s, &n)[s->size];
    int64_t now = qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL);
    g_autofree char *path = g_strdup_printf("%s/%dx%d.jpg", s->frames ? s->frames : ".", z->w, z->h);
    if (now < s->next) {
        timer_mod(s->timer, s->next);
        return false;
    }
    s->next = MAX(s->next + INTERVAL * 100ll, now);
    if (!g_file_get_contents(path, (char **)&s->frame, &s->len, NULL) || !s->len
        || s->len > z->w * z->h * 2u) {
        g_clear_pointer(&s->frame, g_free);
        timer_mod(s->timer, now + INTERVAL * 100ll);
        return false;
    }
    s->at = 0;
    s->fid = !s->fid;
    return true;
}

static void cam_wake(void *opaque)
{
    CamState *s = opaque;
    usb_wakeup(s->in, 0);
}

static void cam_reset(USBDevice *dev)
{
    CamState *s = KILN_CAM(dev);
    if (s->streaming) {
        stream(s, false);
    }
    memset(s->probe, 0, sizeof(s->probe));
    probe_fit(s);
}

static void cam_control(USBDevice *dev, USBPacket *p, int request, int value,
                        int index, int length, uint8_t *data)
{
    CamState *s = KILN_CAM(dev);
    int cs = value >> 8;
    if (request == (EndpointOutRequest | USB_REQ_CLEAR_FEATURE) && (index & 0xff) == 0x81) {
        stream(s, false);       /* how a driver ends a bulk stream */
    }
    if (usb_desc_handle_control(dev, p, request, value, index, length, data) >= 0) {
        return;
    }
    if ((index & 0xff) == 1 && (cs == 1 || cs == 2)) {
        int n = MIN(length, (int)sizeof(s->probe));
        switch (request) {
        case ClassInterfaceOutRequest | 0x01:           /* SET_CUR */
            memcpy(s->probe, data, n);
            probe_fit(s);
            if (cs == 2) {
                stream(s, true);
            }
            return;
        case ClassInterfaceRequest | 0x81 ... ClassInterfaceRequest | 0x84:
        case ClassInterfaceRequest | 0x87:              /* GET_CUR, MIN, MAX, RES, DEF */
            memcpy(data, s->probe, n);
            p->actual_length = n;
            return;
        case ClassInterfaceRequest | 0x85:              /* GET_LEN */
            data[0] = sizeof(s->probe);
            data[1] = 0;
            p->actual_length = MIN(length, 2);
            return;
        case ClassInterfaceRequest | 0x86:              /* GET_INFO */
            data[0] = 3;
            p->actual_length = 1;
            return;
        }
    }
    p->status = USB_RET_STALL;
}

static void cam_data(USBDevice *dev, USBPacket *p)
{
    CamState *s = KILN_CAM(dev);
    if (p->pid != USB_TOKEN_IN || p->ep->nr != 1) {
        p->status = p->pid == USB_TOKEN_IN && p->ep->nr == 3 ? USB_RET_NAK : USB_RET_STALL;
        return;
    }
    if (!s->streaming || (!s->frame && !next_frame(s))) {
        p->status = USB_RET_NAK;
        return;
    }
    if (!s->open) {
        /* a payload: its header, then up to PAYLOAD - 2 bytes of the picture */
        s->left = MIN(s->len - s->at, PAYLOAD - HEADER);
        bool last = s->at + s->left == s->len;
        s->payload[0] = HEADER;
        s->payload[1] = 0x80 | (last ? 2 : 0) | s->fid;
        s->headed = 0;
        s->open = true;
    }
    size_t room = p->iov.size, sent = 0;
    unsigned n = MIN(room, HEADER - s->headed);
    if (n) {
        usb_packet_copy(p, s->payload + s->headed, n);
        s->headed += n;
        sent += n;
    }
    n = MIN(room - sent, s->left);
    if (n) {
        usb_packet_copy(p, s->frame + s->at, n);
        s->at += n;
        s->left -= n;
        sent += n;
    }
    if (!s->left && sent < room) {
        s->open = false;        /* a short packet ended it */
    } else if (!s->left && s->headed == HEADER
               && (s->at % (PAYLOAD - HEADER) == 0 || sent % 512)) {
        s->open = false;        /* a full one */
    }
    if (!s->open && s->at == s->len) {
        g_clear_pointer(&s->frame, g_free);
    }
}

static void cam_realize(USBDevice *dev, Error **errp)
{
    CamState *s = KILN_CAM(dev);
    usb_desc_init(dev);
    s->in = usb_ep_get(dev, USB_TOKEN_IN, 1);
    s->timer = timer_new_ns(QEMU_CLOCK_VIRTUAL, cam_wake, s);
    probe_fit(s);
}

static void cam_unrealize(USBDevice *dev)
{
    CamState *s = KILN_CAM(dev);
    stream(s, false);
    timer_free(s->timer);
}

static const Property cam_properties[] = {
    DEFINE_PROP_STRING("frames", CamState, frames),
};

static void cam_class_init(ObjectClass *klass, const void *data)
{
    DeviceClass *dc = DEVICE_CLASS(klass);
    USBDeviceClass *uc = USB_DEVICE_CLASS(klass);
    uc->realize = cam_realize;
    uc->unrealize = cam_unrealize;
    uc->product_desc = "Sovol M1D camera";
    uc->handle_reset = cam_reset;
    uc->handle_control = cam_control;
    uc->handle_data = cam_data;
    set_bit(DEVICE_CATEGORY_MISC, dc->categories);
    device_class_set_props(dc, cam_properties);
}

static void cam_model_init(ObjectClass *klass, const void *data)
{
    USB_DEVICE_CLASS(klass)->usb_desc = data;
}

static const TypeInfo cam_types[] = {
    {
        .name = TYPE_KILN_CAM, .parent = TYPE_USB_DEVICE, .abstract = true,
        .instance_size = sizeof(CamState), .class_init = cam_class_init,
    },
    { .name = "usb-m1d-webcam", .parent = TYPE_KILN_CAM, .class_init = cam_model_init, .class_data = &desc_webcam },
    { .name = "usb-m1d-nozzle", .parent = TYPE_KILN_CAM, .class_init = cam_model_init, .class_data = &desc_nozzle },
};

DEFINE_TYPES(cam_types)
