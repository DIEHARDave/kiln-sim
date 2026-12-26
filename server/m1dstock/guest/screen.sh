#!/bin/bash
# The panel's hardware stand-ins (server/native/m1dscreen/) where the
# printer's screen programs look for them: /dev/fb0 is our kernel's kilnfb.c,
# the touches come from a virtio port.
set -e
H=/run/kiln/sim/screen
P=/dev/virtio-ports/kiln.touch
for i in $(seq 50); do [ -e $P ] && break; sleep 0.2; done
mkdir -p /dev/input
rm -f /dev/input/event4
mknod /dev/input/event4 c $((0x$(stat -Lc %t $P))) $((0x$(stat -Lc %T $P)))
mount --bind $H/devices /proc/bus/input/devices
touch /usr/lib/libkilnpanel.so
mkdir -p /usr/lib/kiln-gpu
mount --bind $H/libkilnpanel.so /usr/lib/libkilnpanel.so
mount --bind $H/libmali.so.0 "$(readlink -f /usr/lib/libmali.so.0)"
mount --bind $H/kiln-gpu /usr/lib/kiln-gpu
