/* SPDX-License-Identifier: GPL-3.0-or-later
 * Kiln simulator: /dev/fb0 of the emulated Sovol M1D's VM. The picture is an
 * ivshmem device's memory, which the host shows (server/native/m1dpanel.py);
 * the layout is server/native/m1dscreen/panel.c's: 480x854, two pages, 32
 * bits, then what the panel shows of it.
 *
 * This file may be distributed under the terms of the GNU GPLv3 license.
 */
#include <linux/fb.h>
#include <linux/init.h>
#include <linux/io.h>
#include <linux/pci.h>

#define W 480
#define H 854
#define PAGES 2
#define MEM (W * H * PAGES * 4)
#define SHOWN_YOFFSET 0
#define SHOWN_FRAMES 4
#define SHOWN_BLANK 12

static u32 palette[16];

static int kilnfb_check_var(struct fb_var_screeninfo *v, struct fb_info *info)
{
	u32 yoffset = v->yoffset;

	if (yoffset > H * (PAGES - 1))
		return -EINVAL;
	*v = info->var;
	v->yoffset = yoffset;
	return 0;
}

static int kilnfb_pan_display(struct fb_var_screeninfo *v, struct fb_info *info)
{
	char __iomem *shown = info->screen_base + MEM;

	writel(v->yoffset, shown + SHOWN_YOFFSET);
	writel(readl(shown + SHOWN_FRAMES) + 1, shown + SHOWN_FRAMES);
	return 0;
}

static int kilnfb_set_par(struct fb_info *info)
{
	return kilnfb_pan_display(&info->var, info);
}

static int kilnfb_blank(int blank, struct fb_info *info)
{
	writel(blank != 0, info->screen_base + MEM + SHOWN_BLANK);
	return 0;
}

static int kilnfb_setcolreg(u_int n, u_int r, u_int g, u_int b, u_int t,
			    struct fb_info *info)
{
	if (n >= 16)
		return -EINVAL;
	palette[n] = (r >> 8) << 16 | (g & 0xff00) | b >> 8;
	return 0;
}

static struct fb_ops kilnfb_ops = {
	.owner = THIS_MODULE,
	.fb_check_var = kilnfb_check_var,
	.fb_set_par = kilnfb_set_par,
	.fb_pan_display = kilnfb_pan_display,
	.fb_blank = kilnfb_blank,
	.fb_setcolreg = kilnfb_setcolreg,
	.fb_fillrect = cfb_fillrect,
	.fb_copyarea = cfb_copyarea,
	.fb_imageblit = cfb_imageblit,
};

static int kilnfb_probe(struct pci_dev *pdev, const struct pci_device_id *id)
{
	struct fb_info *info;
	int ret = pcim_enable_device(pdev);

	if (ret)
		return ret;
	if (pci_resource_len(pdev, 2) < MEM + PAGE_SIZE)
		return -ENODEV;
	ret = pci_request_region(pdev, 2, "kilnfb");
	if (ret)
		return ret;
	info = framebuffer_alloc(0, &pdev->dev);
	if (!info)
		return -ENOMEM;
	info->screen_base = devm_ioremap_wc(&pdev->dev, pci_resource_start(pdev, 2),
					    pci_resource_len(pdev, 2));
	if (!info->screen_base) {
		framebuffer_release(info);
		return -ENOMEM;
	}
	strcpy(info->fix.id, "kilnfb");
	info->fix.smem_start = pci_resource_start(pdev, 2);
	info->fix.smem_len = pci_resource_len(pdev, 2);
	info->fix.type = FB_TYPE_PACKED_PIXELS;
	info->fix.visual = FB_VISUAL_TRUECOLOR;
	info->fix.xpanstep = info->fix.ypanstep = 1;
	info->fix.line_length = W * 4;
	info->var.xres = info->var.xres_virtual = W;
	info->var.yres = H;
	info->var.yres_virtual = H * PAGES;
	info->var.bits_per_pixel = 32;
	info->var.blue = (struct fb_bitfield){ 0, 8, 0 };
	info->var.green = (struct fb_bitfield){ 8, 8, 0 };
	info->var.red = (struct fb_bitfield){ 16, 8, 0 };
	info->var.transp = (struct fb_bitfield){ 24, 8, 0 };
	info->var.width = 62;
	info->var.height = 110;
	info->fbops = &kilnfb_ops;
	info->flags = FBINFO_DEFAULT | FBINFO_HWACCEL_YPAN;
	info->pseudo_palette = palette;
	ret = register_framebuffer(info);
	if (ret)
		framebuffer_release(info);
	return ret;
}

static const struct pci_device_id kilnfb_ids[] = {
	{ PCI_DEVICE(0x1af4, 0x1110) },
	{ }
};

static struct pci_driver kilnfb_driver = {
	.name = "kilnfb",
	.id_table = kilnfb_ids,
	.probe = kilnfb_probe,
};
builtin_pci_driver(kilnfb_driver);
