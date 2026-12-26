#!/bin/sh
# Moonraker for kiln-sim, with the bridge to the tab's klippy (bridge.py)
#
# This file may be distributed under the terms of the GNU GPLv3 license.
set -eu
data=/data/printer_data
mkdir -p "$data/config" "$data/logs" "$data/gcodes" "$data/database"
# Moonraker, the bridge and the screen run as the user kiln, not root (a volume from
# before that is root's: hand it over)
chown -R kiln:kiln /data
# the image's config on every start: it is part of the sim, not edited
# here, and root's, so nobody changes it through Moonraker
chown -R root:root "$data/config"
cp /opt/kiln/moonraker.conf "$data/config/"
# Kiln OS plugins with a Moonraker part, where Kiln OS keeps them: Sleigh
# the Demons (its component and [sleigh]; sleighd_sim.py stands in for its
# root helper)
mkdir -p /data/ad5x/plugins
ln -sfn /opt/plugins/sleigh /data/ad5x/plugins/sleigh
export AD5X_MOONRAKER_COMPONENTS=/data/ad5x/plugins/sleigh/moonraker/components
printf '# kiln-sim: the Kiln OS plugins installed here (entrypoint.sh)\n[sleigh]\n' \
    > "$data/config/kiln-sim-plugins.conf"
chmod -R a+rX,go-w "$data/config"
install -d -o kiln -g kiln /run/sleigh
as_kiln="setpriv --reuid=kiln --regid=kiln --init-groups --no-new-privs"
export HOME=/data
SLEIGH_SAVE=$data/sleigh $as_kiln python3 /opt/kiln/sleighd_sim.py &
$as_kiln python3 /opt/kiln/bridge.py &
# the printer's screen on this host: the HelixScreen the page picks (screend.py)
$as_kiln python3 /opt/kiln/screend.py &
cd /opt/moonraker
exec $as_kiln python3 -m moonraker -d "$data"
