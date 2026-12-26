// SPDX-License-Identifier: GPL-2.0
/*
 * Kiln simulator: 128 GPIO lines with the RK3562's numbers (0-127) that only
 * remember their value, for a VM without the chip's GPIO blocks. The board
 * supplies and boot lines are then set through /sys/class/gpio as on the
 * printer; pins.sh tells the host about them.
 */
#include <linux/bitmap.h>
#include <linux/gpio/driver.h>
#include <linux/module.h>

static DECLARE_BITMAP(level, 128);
static DECLARE_BITMAP(input, 128);

static int sg_get(struct gpio_chip *c, unsigned int n) { return test_bit(n, level); }
static void sg_set(struct gpio_chip *c, unsigned int n, int v) { assign_bit(n, level, v); }
static int sg_dir(struct gpio_chip *c, unsigned int n) { return test_bit(n, input); }
static int sg_in(struct gpio_chip *c, unsigned int n) { set_bit(n, input); return 0; }
static int sg_out(struct gpio_chip *c, unsigned int n, int v)
{
	clear_bit(n, input);
	assign_bit(n, level, v);
	return 0;
}

static struct gpio_chip chip = {
	.label = "kiln-sim", .owner = THIS_MODULE, .base = 0, .ngpio = 128,
	.get = sg_get, .set = sg_set, .get_direction = sg_dir,
	.direction_input = sg_in, .direction_output = sg_out,
};

static int __init sg_init(void) { return gpiochip_add_data(&chip, NULL); }
static void __exit sg_exit(void) { gpiochip_remove(&chip); }
module_init(sg_init);
module_exit(sg_exit);
MODULE_LICENSE("GPL");
