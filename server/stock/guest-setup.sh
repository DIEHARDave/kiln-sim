#!/bin/sh
# guest-setup.sh: the only changes the sim makes to FLSun's system, put in
# the running guest over ssh (root, password 1, port SSH_PORT):
# - a udev rule naming the emulated USB serial adapter (QEMU's FTDI) like
#   the T1's CH340, so printer.cfg's [mcu] serial finds the mainboard
# - the SoC temperature FLSun's [temperature_sensor host] reads: the virt
#   board has no thermal zone, so a fixed 45 C on a tmpfs, before Klipper
# Run once per run.qcow2 (RESET=1 starts from the factory image without
# them). ASKPASS: a script that prints the password.
set -e
P=${SSH_PORT:-7322}
g() {
    SSH_ASKPASS=${ASKPASS:?set ASKPASS} SSH_ASKPASS_REQUIRE=force DISPLAY=x \
        ssh -p "$P" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null \
        -o PubkeyAuthentication=no -o LogLevel=ERROR root@127.0.0.1 "$@"
}
g 'cat > /etc/udev/rules.d/99-kiln-sim-mcu.rules' <<'EOF'
# kiln-sim: the emulated mainboard's USB serial adapter, named like the T1's CH340
SUBSYSTEM=="tty", ATTRS{idVendor}=="0403", ATTRS{idProduct}=="6001", SYMLINK+="serial/by-id/usb-1a86_USB_Serial-if00-port0"
EOF
g 'cat > /etc/systemd/system/kiln-sim-thermal.service' <<'EOF'
[Unit]
Description=kiln-sim: the SoC temperature for Klipper (the virt board has none)
DefaultDependencies=no
Before=klipper.service
After=sysinit.target

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/bin/sh -c '[ -e /sys/class/thermal/thermal_zone0/temp ] && exit 0; mount -t tmpfs kiln-sim-thermal /sys/class/thermal && mkdir /sys/class/thermal/thermal_zone0 && echo 45000 > /sys/class/thermal/thermal_zone0/temp'

[Install]
WantedBy=multi-user.target
EOF
g 'systemctl daemon-reload && systemctl enable --now kiln-sim-thermal.service && udevadm control --reload && udevadm trigger --subsystem-match=tty && sleep 2 && ls -l /dev/serial/by-id/ && cat /sys/class/thermal/thermal_zone0/temp && systemctl restart klipper'
