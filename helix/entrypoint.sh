#!/bin/sh
# Moonraker for kiln-sim, with the bridge to the tab's klippy (bridge.py)
#
# This file may be distributed under the terms of the GNU GPLv3 license.
set -eu
data=/data/printer_data
mkdir -p "$data/config" "$data/logs" "$data/gcodes" "$data/database"
[ -e "$data/config/moonraker.conf" ] || cp /opt/kiln/moonraker.conf "$data/config/"
python3 /opt/kiln/bridge.py &
cd /opt/moonraker
exec python3 -m moonraker -d "$data"
