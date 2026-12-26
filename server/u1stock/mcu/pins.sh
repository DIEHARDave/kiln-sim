#!/bin/sh
# Kiln simulator, U1 VM with simgpio.ko: tells usbboards.py on the host about
# the board supplies and boot lines, as soon as one changes.
#   pins.sh http://10.0.2.2:PORT
SYS=/sys/class/gpio old=
v() { read -r x 2>/dev/null < $SYS/gpio$1/value || x=$2; [ -z "$3" ] || x=$((1 - x)); }
while :; do
	new=
	v 16 0; new="MAIN_MCU_POWER=$x"
	v 21 0; new="$new HEAD_MCU_POWER=$x"
	v 20 0 i; new="$new MAIN_MCU_BOOT=$x"
	v 98 0 i; new="$new HEAD_MCU0_BOOT=$x"
	v 101 0 i; new="$new HEAD_MCU1_BOOT=$x"
	v 102 0 i; new="$new HEAD_MCU2_BOOT=$x"
	v 105 0 i; new="$new HEAD_MCU3_BOOT=$x"
	if [ "$new" != "$old" ]; then
		curl -sf -m 5 -d "$new" "$1/pins" > /dev/null && old=$new
	fi
	usleep 50000 2>/dev/null || sleep 0.05
done
