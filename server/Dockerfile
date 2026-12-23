# Moonraker for kiln-sim's emulated printer, and the bridge that hands it
# the klippy running in the browser tab (server/README.md)
#
# This file may be distributed under the terms of the GNU GPLv3 license.

# Sleigh the Demons (Kiln OS plugin "sleigh", kilnos-labs/kiln-sleigh): the
# plugin as it is, and its game built for this machine from the plugin's own
# source (the plugin ships it built for the AD5X's MIPS). _FORTIFY_SOURCE
# off: src/sl_main.c realpath()s into a 512-byte buffer, which a fortified
# glibc stops at start (Kiln OS's Buildroot doesn't fortify)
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

RUN apt-get update && apt-get install -y --no-install-recommends \
        git libsodium23 curl iproute2 && \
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

COPY bridge.py entrypoint.sh moonraker.conf sleighd_sim.py /opt/kiln/
RUN chmod 0755 /opt/kiln/entrypoint.sh

EXPOSE 7125 7127 7136 8495
ENTRYPOINT ["/opt/kiln/entrypoint.sh"]
