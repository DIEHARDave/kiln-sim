/*
 * Kiln simulator: the Sovol M1D's bridge board on the printer's USB, as
 * Klipper's USB-to-CAN bridge shows itself (usb-m1d-can: gs_usb,
 * 1d50:606f, can0), and as its boot loader does (usb-m1d-boot: a CDC ACM
 * port, 1d50:6177, ttyACM0).
 *
 * The board is emulated elsewhere. The chardev carries can0's frames, 16
 * bytes each, as Linux's struct can_frame, or the port's bytes, both ways.
 * A device is plugged in while its chardev is connected.
 *
 * This file may be distributed under the terms of the GNU GPL v2 or later.
 * SPDX-License-Identifier: GPL-2.0-or-later
 */

#include "qemu/osdep.h"
#include "qapi/error.h"
#include "qemu/bswap.h"
#include "qemu/module.h"
#include "hw/core/qdev-properties.h"
#include "hw/core/qdev-properties-system.h"
#include "hw/usb/usb.h"
#include "chardev/char-fe.h"
#include "desc.h"

#define TYPE_KILN_CAN "usb-m1d-bridge"
OBJECT_DECLARE_SIMPLE_TYPE(CanState, KILN_CAN)

#define FRAME 16
#define HOST_FRAME 20           /* struct gs_host_frame: echo_id first */
#define QUEUE 1024

struct CanState {
    USBDevice dev;
    CharFrontend chr;
    USBEndpoint *bulk_in;
    uint8_t q[QUEUE][HOST_FRAME];
    unsigned head, n;
    uint8_t part[FRAME];
    unsigned part_n;
    bool started, serial;
    uint8_t bytes[4096];        /* the port's, from the board */
    unsigned bytes_n;
};

enum { STR_MANUFACTURER = 1, STR_PRODUCT, STR_SERIAL };

static const USBDescStrings strings = {
    [STR_MANUFACTURER] = "Klipper",
    [STR_PRODUCT] = "stm32f407xx",
    [STR_SERIAL] = "1234567899ABCDEF01234548",
};

static const USBDescIface iface = {
    .bInterfaceNumber = 0, .bNumEndpoints = 2,
    .bInterfaceClass = 0xff, .bInterfaceSubClass = 0xff, .bInterfaceProtocol = 0xff,
    .eps = (USBDescEndpoint[]) {
        { .bEndpointAddress = 0x81, .bmAttributes = USB_ENDPOINT_XFER_BULK, .wMaxPacketSize = 64 },
        { .bEndpointAddress = 0x02, .bmAttributes = USB_ENDPOINT_XFER_BULK, .wMaxPacketSize = 64 },
    },
};

static const USBDescDevice device = {
    .bcdUSB = 0x0200, .bMaxPacketSize0 = 64, .bNumConfigurations = 1,
    .confs = (USBDescConfig[]) {
        {
            .bNumInterfaces = 1, .bConfigurationValue = 1,
            .bmAttributes = USB_CFG_ATT_ONE | USB_CFG_ATT_SELFPOWER, .bMaxPower = 50,
            .nif = 1, .ifs = &iface,
        },
    },
};

static const USBDesc desc = {
    .id = { .idVendor = 0x1d50, .idProduct = 0x606f, .bcdDevice = 0x0100,
            .iManufacturer = STR_MANUFACTURER, .iProduct = STR_PRODUCT, .iSerialNumber = STR_SERIAL },
    .full = &device, .str = strings,
};

static const USBDescStrings boot_strings = {
    [STR_MANUFACTURER] = "CanBoot",
    [STR_PRODUCT] = "stm32f407xx",
    [STR_SERIAL] = "1234567899ABCDEF01234548",
};

static const USBDescIface boot_ifaces[] = {
    {
        .bInterfaceNumber = 0, .bNumEndpoints = 1,
        .bInterfaceClass = USB_CLASS_COMM, .bInterfaceSubClass = 2, .bInterfaceProtocol = 1,
        .ndesc = 4,
        .descs = (USBDescOther[]) {
            { .data = (uint8_t[]) { 5, 0x24, 0x00, 0x10, 0x01 } },      /* header, CDC 1.10 */
            { .data = (uint8_t[]) { 5, 0x24, 0x01, 0, 1 } },            /* call management */
            { .data = (uint8_t[]) { 4, 0x24, 0x02, 6 } },               /* ACM */
            { .data = (uint8_t[]) { 5, 0x24, 0x06, 0, 1 } },            /* union */
        },
        .eps = (USBDescEndpoint[]) {
            { .bEndpointAddress = 0x83, .bmAttributes = USB_ENDPOINT_XFER_INT, .wMaxPacketSize = 8,
              .bInterval = 255 },
        },
    }, {
        .bInterfaceNumber = 1, .bNumEndpoints = 2, .bInterfaceClass = USB_CLASS_CDC_DATA,
        .eps = (USBDescEndpoint[]) {
            { .bEndpointAddress = 0x02, .bmAttributes = USB_ENDPOINT_XFER_BULK, .wMaxPacketSize = 64 },
            { .bEndpointAddress = 0x81, .bmAttributes = USB_ENDPOINT_XFER_BULK, .wMaxPacketSize = 64 },
        },
    },
};

static const USBDescDevice boot_device = {
    .bcdUSB = 0x0200, .bDeviceClass = USB_CLASS_COMM, .bMaxPacketSize0 = 64, .bNumConfigurations = 1,
    .confs = (USBDescConfig[]) {
        {
            .bNumInterfaces = 2, .bConfigurationValue = 1,
            .bmAttributes = USB_CFG_ATT_ONE | USB_CFG_ATT_SELFPOWER, .bMaxPower = 50,
            .nif = 2, .ifs = boot_ifaces,
        },
    },
};

static const USBDesc boot_desc = {
    .id = { .idVendor = 0x1d50, .idProduct = 0x6177, .bcdDevice = 0x0100,
            .iManufacturer = STR_MANUFACTURER, .iProduct = STR_PRODUCT, .iSerialNumber = STR_SERIAL },
    .full = &boot_device, .str = boot_strings,
};

static void can_queue(CanState *s, uint32_t echo, const uint8_t *f)
{
    if (s->n == QUEUE) {
        return;
    }
    uint8_t *h = s->q[(s->head + s->n++) % QUEUE];
    stl_le_p(h, echo);
    memcpy(h + 4, f, 5);        /* the id and the length */
    memset(h + 9, 0, 3);
    memcpy(h + 12, f + 8, 8);
    usb_wakeup(s->bulk_in, 0);
}

static int can_room(void *opaque)
{
    CanState *s = opaque;
    return sizeof(s->bytes) - s->bytes_n;
}

static void can_receive(void *opaque, const uint8_t *buf, int size)
{
    CanState *s = opaque;
    if (s->serial) {
        size = MIN(size, (int)(sizeof(s->bytes) - s->bytes_n));
        memcpy(s->bytes + s->bytes_n, buf, size);
        s->bytes_n += size;
        usb_wakeup(s->bulk_in, 0);
        return;
    }
    while (size--) {
        s->part[s->part_n++] = *buf++;
        if (s->part_n == FRAME) {
            s->part_n = 0;
            if (s->started) {
                can_queue(s, UINT32_MAX, s->part);
            }
        }
    }
}

static void can_event(void *opaque, QEMUChrEvent event)
{
    CanState *s = opaque;
    if (event == CHR_EVENT_OPENED && !s->dev.attached) {
        s->part_n = 0;
        usb_device_attach(&s->dev, &error_abort);
    } else if (event == CHR_EVENT_CLOSED && s->dev.attached) {
        usb_device_detach(&s->dev);
    }
}

static void can_reset(USBDevice *dev)
{
    CanState *s = KILN_CAN(dev);
    s->started = false;
    s->n = s->bytes_n = 0;
}

static void can_control(USBDevice *dev, USBPacket *p, int request, int value,
                        int index, int length, uint8_t *data)
{
    CanState *s = KILN_CAN(dev);
    if (usb_desc_handle_control(dev, p, request, value, index, length, data) >= 0) {
        return;
    }
    if (s->serial) {
        switch (request) {
        case ClassInterfaceOutRequest | 0x20:   /* SET_LINE_CODING */
        case ClassInterfaceOutRequest | 0x22:   /* SET_CONTROL_LINE_STATE */
            return;
        }
        p->status = USB_RET_STALL;
        return;
    }
    switch (request) {
    case VendorInterfaceOutRequest | 0:         /* HOST_FORMAT */
    case VendorInterfaceOutRequest | 1:         /* BITTIMING */
        return;
    case VendorInterfaceOutRequest | 2:         /* MODE: reset, start */
        s->started = length >= 4 && ldl_le_p(data) == 1;
        s->n = 0;
        return;
    case VendorInterfaceRequest | 4: {          /* BT_CONST, as Klipper's bridge has them */
        static const uint32_t c[10] = { 0, 48000000, 1, 16, 1, 8, 4, 1, 1024, 1 };
        for (int i = 0; i < 10; i++) {
            stl_le_p(data + 4 * i, c[i]);
        }
        p->actual_length = MIN(length, 40);
        return;
    }
    case VendorInterfaceRequest | 5:            /* DEVICE_CONFIG: one channel */
        memset(data, 0, 12);
        stl_le_p(data + 4, 2);
        stl_le_p(data + 8, 1);
        p->actual_length = MIN(length, 12);
        return;
    }
    p->status = USB_RET_STALL;
}

static void can_data(USBDevice *dev, USBPacket *p)
{
    CanState *s = KILN_CAN(dev);
    if (s->serial) {
        if (p->pid == USB_TOKEN_OUT && p->ep->nr == 2) {
            g_autofree uint8_t *b = g_malloc(p->iov.size);
            int size = p->iov.size;
            usb_packet_copy(p, b, size);
            qemu_chr_fe_write_all(&s->chr, b, size);
        } else if (p->pid == USB_TOKEN_IN && p->ep->nr == 1 && s->bytes_n) {
            unsigned n = MIN(p->iov.size, MIN(s->bytes_n, 63));     /* (a short packet: the end) */
            usb_packet_copy(p, s->bytes, n);
            s->bytes_n -= n;
            memmove(s->bytes, s->bytes + n, s->bytes_n);
            qemu_chr_fe_accept_input(&s->chr);
        } else {
            p->status = p->pid == USB_TOKEN_IN ? USB_RET_NAK : USB_RET_STALL;
        }
        return;
    }
    if (p->pid == USB_TOKEN_IN && p->ep->nr == 1) {
        if (!s->n) {
            p->status = USB_RET_NAK;
            return;
        }
        usb_packet_copy(p, s->q[s->head], MIN(p->iov.size, HOST_FRAME));
        s->head = (s->head + 1) % QUEUE;
        s->n--;
    } else if (p->pid == USB_TOKEN_OUT && p->ep->nr == 2 && p->iov.size >= HOST_FRAME) {
        uint8_t h[HOST_FRAME], f[FRAME] = { 0 };
        unsigned size = p->iov.size;
        usb_packet_copy(p, h, sizeof(h));
        p->actual_length = size;
        memcpy(f, h + 4, 5);
        memcpy(f + 8, h + 12, 8);
        qemu_chr_fe_write_all(&s->chr, f, sizeof(f));
        can_queue(s, ldl_le_p(h), f);           /* sent */
    } else {
        p->status = USB_RET_STALL;
    }
}

static void can_realize(USBDevice *dev, Error **errp)
{
    CanState *s = KILN_CAN(dev);
    if (!qemu_chr_fe_backend_connected(&s->chr)) {
        error_setg(errp, "chardev is required");
        return;
    }
    usb_desc_init(dev);
    dev->auto_attach = 0;
    s->bulk_in = usb_ep_get(dev, USB_TOKEN_IN, 1);
    qemu_chr_fe_set_handlers(&s->chr, can_room, can_receive, can_event, NULL, s, NULL, true);
    if (qemu_chr_fe_backend_open(&s->chr) && !dev->attached) {
        usb_device_attach(dev, &error_abort);
    }
}

static const Property can_properties[] = {
    DEFINE_PROP_CHR("chardev", CanState, chr),
};

static void can_class_init(ObjectClass *klass, const void *data)
{
    DeviceClass *dc = DEVICE_CLASS(klass);
    USBDeviceClass *uc = USB_DEVICE_CLASS(klass);
    uc->realize = can_realize;
    uc->handle_reset = can_reset;
    uc->handle_control = can_control;
    uc->handle_data = can_data;
    device_class_set_props(dc, can_properties);
}

static void gs_class_init(ObjectClass *klass, const void *data)
{
    USB_DEVICE_CLASS(klass)->product_desc = "Sovol M1D USB-to-CAN bridge board";
    USB_DEVICE_CLASS(klass)->usb_desc = &desc;
}

static void boot_class_init(ObjectClass *klass, const void *data)
{
    USB_DEVICE_CLASS(klass)->product_desc = "Sovol M1D bridge board's boot loader";
    USB_DEVICE_CLASS(klass)->usb_desc = &boot_desc;
}

static void boot_init(Object *obj)
{
    KILN_CAN(obj)->serial = true;
}

static const TypeInfo can_types[] = {
    {
        .name = TYPE_KILN_CAN,
        .parent = TYPE_USB_DEVICE,
        .instance_size = sizeof(CanState),
        .class_init = can_class_init,
        .abstract = true,
    }, {
        .name = "usb-m1d-can",
        .parent = TYPE_KILN_CAN,
        .class_init = gs_class_init,
    }, {
        .name = "usb-m1d-boot",
        .parent = TYPE_KILN_CAN,
        .instance_init = boot_init,
        .class_init = boot_class_init,
    },
};

static void can_register(void)
{
    type_register_static_array(can_types, ARRAY_SIZE(can_types));
}

type_init(can_register)
