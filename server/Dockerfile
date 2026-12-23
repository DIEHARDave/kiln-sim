# Moonraker for kiln-sim's emulated printer, and the bridge that hands it
# the klippy running in the browser tab (server/README.md)
#
# This file may be distributed under the terms of the GNU GPLv3 license.

# Sleigh the Demons (Kiln OS plugin "sleigh", kilnos-labs/kiln-sleigh): the
# plugin as it is, and its game built for this machine from the plugin's own
# source (the plugin ships it built for the AD5X's MIPS). _FORTIFY_SOURCE
# off: src/sl_main.c realpath()s into a 512-byte buffer, which a fortified
# glibc stops at start (Kiln OS's Buildroot doesn't fortify)
# Kiln OS's HelixScreen builds (server/helix-vendored.sh's images): the
# screen runs on this host, one at a time (screend.py)
ARG HELIX_FLSUN=kiln-sim/helixscreen-homeserver:kiln-flsun
ARG HELIX_C5=kiln-sim/helixscreen-homeserver:kiln-c5
ARG HELIX_AD5X=kiln-sim/helixscreen-homeserver:kiln-ad5x
# the U1 on PAXX's Extended Firmware: upstream HelixScreen, the release PAXX
# pins (overlays/firmware-extended/69-app-helixscreen), upstream's image
ARG HELIX_PAXX_U1=ghcr.io/prestonbrown/helixscreen-homeserver:1.1.3
FROM ${HELIX_FLSUN} AS helix-flsun
FROM ${HELIX_C5} AS helix-c5
FROM ${HELIX_AD5X} AS helix-ad5x
FROM ${HELIX_PAXX_U1} AS helix-paxx-u1

FROM debian:bookworm-slim AS sleigh
RUN apt-get update && apt-get install -y --no-install-recommends \
        ca-certificates git gcc make patch libc6-dev && \
    rm -rf /var/lib/apt/lists/*
ARG SLEIGH_REPO=https://github.com/kilnos-labs/kiln-sleigh.git
ARG SLEIGH_REF=c176018
RUN git clone "$SLEIGH_REPO" /opt/sleigh && git -C /opt/sleigh checkout -q "$SLEIGH_REF" && \
    cp -r /opt/sleigh/source/game /tmp/game && \
    make -C /tmp/game -j4 B=out \
        UPSTREAM=/opt/sleigh/source/upstream/doomgeneric/doomgeneric \
        CFLAGS="-O2 -U_FORTIFY_SOURCE -D_FORTIFY_SOURCE=0" out/sleigh && \
    cp /tmp/game/out/sleigh /opt/sleigh/bin/sleigh-x86 && rm -rf /opt/sleigh/.git

FROM python:3.12-slim-bookworm

# (libusb, libudev, libstdc++: HelixScreen's)
RUN apt-get update && apt-get install -y --no-install-recommends \
        git libsodium23 curl iproute2 libusb-1.0-0 libudev1 libstdc++6 && \
    rm -rf /var/lib/apt/lists/*

ARG MOONRAKER_REF=master
RUN git clone --depth 1 --branch "$MOONRAKER_REF" \
        https://github.com/Arksine/moonraker /opt/moonraker && \
    pip install --no-cache-dir -r /opt/moonraker/scripts/moonraker-requirements.txt
# Kiln OS's Moonraker loads the enabled plugins' components (kiln-os
# buildroot/patches/shared/moonraker/0002-*.patch, the same file)
COPY moonraker-plugin-components.patch /tmp/
RUN git -C /opt/moonraker apply /tmp/moonraker-plugin-components.patch

COPY --from=sleigh /opt/sleigh /opt/plugins/sleigh
COPY --from=helix-flsun /opt/helixscreen /opt/helix/kiln-flsun
COPY --from=helix-c5 /opt/helixscreen /opt/helix/kiln-c5
COPY --from=helix-ad5x /opt/helixscreen /opt/helix/kiln-ad5x
COPY --from=helix-paxx-u1 /opt/helixscreen /opt/helix/paxx-u1

COPY bridge.py entrypoint.sh moonraker.conf sleighd_sim.py screend.py /opt/kiln/
RUN chmod 0755 /opt/kiln/entrypoint.sh

# Moonraker, the bridge, Sleigh's helper and game, the screen (HelixScreen's
# Screen Sharing) and the screen's supervisor
EXPOSE 7125 7127 7130 7136 7139 8495
ENTRYPOINT ["/opt/kiln/entrypoint.sh"]
