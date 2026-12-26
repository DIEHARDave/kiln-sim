/*
 * Kiln simulator: a Realtek RTL8153B USB Ethernet adapter (0bda:8153).
 *
 * The chip has two configurations. In the first, its default, it speaks
 * Realtek's own protocol (Linux: r8152): modeled as far as a driver reads
 * the chip's version, 0x6010, which kernels before 4.13 don't know
 * ("Unknown version 0x6010"). The second is CDC Ethernet (cdc_ether), and
 * works. The cable is the network's link (QMP set_link).
 *
 * This file may be distributed under the terms of the GNU GPL v2 or later.
 * SPDX-License-Identifier: GPL-2.0-or-later
 */

#include "qemu/osdep.h"
#include "qapi/error.h"
#include "qemu/iov.h"
#include "qemu/module.h"
#include "hw/core/qdev-properties.h"
#include "hw/usb/usb.h"
#include "net/net.h"
#include "desc.h"

#define TYPE_KILN_RTL8153 "usb-rtl8153b"
OBJECT_DECLARE_SIMPLE_TYPE(Rtl8153State, KILN_RTL8153)

#define CONFIG_REALTEK 1
#define CONFIG_CDC 2
#define FRAME_MAX 2048
#define MPS 512

struct Rtl8153State {
    USBDevice dev;
    NICState *nic;
    NICConf conf;
    USBEndpoint *bulk_in, *intr;
    uint8_t in[FRAME_MAX], out[FRAME_MAX];
    unsigned in_len, in_ptr, out_len;
    int notify;                 /* CDC notifications to send: 2 speed, 1 link */
    char mac[13];
};

enum { STR_MANUFACTURER = 1, STR_PRODUCT, STR_MAC, STR_SERIAL = 6 };

static const USBDescStrings strings = {
    [STR_MANUFACTURER] = "Realtek",
    [STR_PRODUCT] = "USB 10/100/1000 LAN",
};

#define EP(addr, type, size, every) \
    { .bEndpointAddress = addr, .bmAttributes = type, .wMaxPacketSize = size, .bInterval = every }

static const USBDescIface iface_realtek = {
    .bInterfaceNumber = 0, .bNumEndpoints = 3,
    .bInterfaceClass = 0xff, .bInterfaceSubClass = 0xff,
    .eps = (USBDescEndpoint[]) {
        EP(0x81, USB_ENDPOINT_XFER_BULK, MPS, 0),
        EP(0x02, USB_ENDPOINT_XFER_BULK, MPS, 0),
        EP(0x83, USB_ENDPOINT_XFER_INT, 2, 8),
    },
};

static const USBDescIface ifaces_cdc[] = {
    {
        .bInterfaceNumber = 0, .bNumEndpoints = 1,
        .bInterfaceClass = USB_CLASS_COMM, .bInterfaceSubClass = 6,
        .ndesc = 3,
        .descs = (USBDescOther[]) {
            { .data = (uint8_t[]) { 5, 0x24, 0x00, 0x10, 0x01 } },      /* header, CDC 1.10 */
            { .data = (uint8_t[]) { 5, 0x24, 0x06, 0, 1 } },            /* union */
            { .data = (uint8_t[]) { 13, 0x24, 0x0f, STR_MAC, 0, 0, 0, 0,
                                    1514 & 0xff, 1514 >> 8, 0, 0, 0 } },
        },
        .eps = (USBDescEndpoint[]) { EP(0x83, USB_ENDPOINT_XFER_INT, 16, 8) },
    }, {
        .bInterfaceNumber = 1, .bAlternateSetting = 0, .bInterfaceClass = USB_CLASS_CDC_DATA,
    }, {
        .bInterfaceNumber = 1, .bAlternateSetting = 1, .bNumEndpoints = 2,
        .bInterfaceClass = USB_CLASS_CDC_DATA,
        .eps = (USBDescEndpoint[]) {
            EP(0x81, USB_ENDPOINT_XFER_BULK, MPS, 0),
            EP(0x02, USB_ENDPOINT_XFER_BULK, MPS, 0),
        },
    },
};

static const USBDescDevice device = {
    .bcdUSB = 0x0210, .bMaxPacketSize0 = 64, .bNumConfigurations = 2,
    .confs = (USBDescConfig[]) {
        {
            .bNumInterfaces = 1, .bConfigurationValue = CONFIG_REALTEK,
            .bmAttributes = USB_CFG_ATT_ONE | USB_CFG_ATT_WAKEUP, .bMaxPower = 175,
            .nif = 1, .ifs = &iface_realtek,
        }, {
            .bNumInterfaces = 2, .bConfigurationValue = CONFIG_CDC,
            .bmAttributes = USB_CFG_ATT_ONE | USB_CFG_ATT_WAKEUP, .bMaxPower = 175,
            .nif = ARRAY_SIZE(ifaces_cdc), .ifs = ifaces_cdc,
        },
    },
};

static const USBDesc desc = {
    .id = { .idVendor = 0x0bda, .idProduct = 0x8153, .bcdDevice = 0x3100,
            .iManufacturer = STR_MANUFACTURER, .iProduct = STR_PRODUCT, .iSerialNumber = STR_SERIAL },
    .full = &device, .high = &device, .str = strings,
};

static void frame_done(Rtl8153State *s)
{
    s->in_len = s->in_ptr = 0;
    qemu_flush_queued_packets(qemu_get_queue(s->nic));
}

static void nic_reset(USBDevice *dev)
{
    Rtl8153State *s = KILN_RTL8153(dev);
    s->in_len = s->in_ptr = s->out_len = 0;
    s->notify = 2;
}

static void nic_control(USBDevice *dev, USBPacket *p, int request, int value,
                        int index, int length, uint8_t *data)
{
    Rtl8153State *s = KILN_RTL8153(dev);
    int ret = usb_desc_handle_control(dev, p, request, value, index, length, data);
    if (ret >= 0) {
        if (request == (DeviceOutRequest | USB_REQ_SET_CONFIGURATION)) {
            nic_reset(dev);
        }
        return;
    }
    switch (request) {
    case VendorDeviceRequest | 5:       /* RTL8152_REQ_GET_REGS */
        memset(data, 0, length);
        if (index == 0x100 && value <= 0xe610 && value + length >= 0xe614) {
            data[0xe612 - value] = 0x10;        /* PLA_TCR0: the version, 0x6010 */
            data[0xe613 - value] = 0x60;
        }
        p->actual_length = length;
        return;
    case VendorDeviceOutRequest | 5:    /* RTL8152_REQ_SET_REGS */
        return;
    case ClassInterfaceOutRequest | 0x43:       /* SET_ETHERNET_PACKET_FILTER */
        s->notify = 2;
        usb_wakeup(s->intr, 0);
        return;
    }
    p->status = USB_RET_STALL;
}

static void notification(Rtl8153State *s, USBPacket *p)
{
    bool up = !qemu_get_queue(s->nic)->link_down;
    if (s->dev.configuration != CONFIG_CDC || !s->notify) {
        p->status = USB_RET_NAK;
        return;
    }
    if (s->notify == 2 && p->iov.size >= 16) {
        /* CONNECTION_SPEED_CHANGE: 1 Gbit/s both ways */
        uint8_t m[16] = { 0xa1, 0x2a, 0, 0, 0, 0, 8, 0 };
        stl_le_p(m + 8, up ? 1000000000 : 0);
        stl_le_p(m + 12, up ? 1000000000 : 0);
        usb_packet_copy(p, m, sizeof(m));
    } else {
        uint8_t m[8] = { 0xa1, 0x00, up, 0, 0, 0, 0, 0 };       /* NETWORK_CONNECTION */
        usb_packet_copy(p, m, sizeof(m));
    }
    s->notify--;
}

static void nic_data(USBDevice *dev, USBPacket *p)
{
    Rtl8153State *s = KILN_RTL8153(dev);
    if (p->pid == USB_TOKEN_IN && p->ep->nr == 3) {
        notification(s, p);
    } else if (p->pid == USB_TOKEN_IN && p->ep->nr == 1) {
        if (!s->in_len) {
            p->status = USB_RET_NAK;
            return;
        }
        unsigned n = MIN(s->in_len - s->in_ptr, p->iov.size);
        usb_packet_copy(p, s->in + s->in_ptr, n);
        s->in_ptr += n;
        /* the frame ends with a short packet, or an empty one */
        if (s->in_ptr == s->in_len && (n < p->iov.size || s->in_len % MPS)) {
            frame_done(s);
        }
    } else if (p->pid == USB_TOKEN_OUT && p->ep->nr == 2) {
        unsigned size = p->iov.size, n = MIN(size, sizeof(s->out) - s->out_len);
        usb_packet_copy(p, s->out + s->out_len, n);
        p->actual_length = size;
        s->out_len += n;
        if (size % MPS || !size) {
            if (dev->configuration == CONFIG_CDC && s->out_len >= 14) {
                qemu_send_packet(qemu_get_queue(s->nic), s->out, s->out_len);
            }
            s->out_len = 0;
        }
    } else {
        p->status = USB_RET_STALL;
    }
}

static ssize_t nic_receive(NetClientState *nc, const uint8_t *buf, size_t size)
{
    Rtl8153State *s = qemu_get_nic_opaque(nc);
    if (s->dev.configuration != CONFIG_CDC || !s->dev.altsetting[1] || size > sizeof(s->in)) {
        return size;            /* nobody listens */
    }
    if (s->in_len) {
        return 0;               /* queued until frame_done() */
    }
    memcpy(s->in, buf, size);
    s->in_len = size;
    usb_wakeup(s->bulk_in, 0);
    return size;
}

static void nic_link(NetClientState *nc)
{
    Rtl8153State *s = qemu_get_nic_opaque(nc);
    s->notify = 2;
    usb_wakeup(s->intr, 0);
}

static void nic_cleanup(NetClientState *nc)
{
    Rtl8153State *s = qemu_get_nic_opaque(nc);
    s->nic = NULL;
}

static NetClientInfo net_info = {
    .type = NET_CLIENT_DRIVER_NIC,
    .size = sizeof(NICState),
    .receive = nic_receive,
    .link_status_changed = nic_link,
    .cleanup = nic_cleanup,
};

static void nic_realize(USBDevice *dev, Error **errp)
{
    Rtl8153State *s = KILN_RTL8153(dev);
    usb_desc_init(dev);
    s->bulk_in = usb_ep_get(dev, USB_TOKEN_IN, 1);
    s->intr = usb_ep_get(dev, USB_TOKEN_IN, 3);
    qemu_macaddr_default_if_unset(&s->conf.macaddr);
    s->nic = qemu_new_nic(&net_info, &s->conf, object_get_typename(OBJECT(s)),
                          dev->qdev.id, &dev->qdev.mem_reentrancy_guard, s);
    uint8_t *a = s->conf.macaddr.a;
    qemu_format_nic_info_str(qemu_get_queue(s->nic), a);
    snprintf(s->mac, sizeof(s->mac), "%02X%02X%02X%02X%02X%02X", a[0], a[1], a[2], a[3], a[4], a[5]);
    usb_desc_set_string(dev, STR_MAC, s->mac);
    usb_desc_set_string(dev, STR_SERIAL, s->mac);
}

static void nic_unrealize(USBDevice *dev)
{
    qemu_del_nic(KILN_RTL8153(dev)->nic);
}

static const Property nic_properties[] = {
    DEFINE_NIC_PROPERTIES(Rtl8153State, conf),
};

static void nic_class_init(ObjectClass *klass, const void *data)
{
    DeviceClass *dc = DEVICE_CLASS(klass);
    USBDeviceClass *uc = USB_DEVICE_CLASS(klass);
    uc->realize = nic_realize;
    uc->unrealize = nic_unrealize;
    uc->product_desc = "Realtek RTL8153B USB Ethernet adapter";
    uc->usb_desc = &desc;
    uc->handle_reset = nic_reset;
    uc->handle_control = nic_control;
    uc->handle_data = nic_data;
    set_bit(DEVICE_CATEGORY_NETWORK, dc->categories);
    device_class_set_props(dc, nic_properties);
}

static const TypeInfo nic_type = {
    .name = TYPE_KILN_RTL8153,
    .parent = TYPE_USB_DEVICE,
    .instance_size = sizeof(Rtl8153State),
    .class_init = nic_class_init,
};

static void nic_register(void)
{
    type_register_static(&nic_type);
}

type_init(nic_register)
