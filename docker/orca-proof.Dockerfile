# syntax=docker/dockerfile:1@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183
# Test-only native runtime for the Rust owner suites. Do not publish this image.
ARG TARGETARCH
ARG RUNTIME=debian:trixie-slim@sha256:faa19aad47c2bab02ff384beff2e98af8a452d6a089015a639b502e123d48979
FROM ${RUNTIME} AS snapshot
COPY orca-proof.sources /etc/apt/sources.list.d/debian.sources
RUN apt-get update --error-on=any && apt-get install -y --no-install-recommends \
        ca-certificates curl libseccomp2 \
    && rm -rf /var/lib/apt/lists/*

FROM snapshot AS appimage-amd64
ENV APPIMAGE=OrcaSlicer_Linux_AppImage_Ubuntu2404_V2.5.5.AppImage \
    APPIMAGE_SHA256=9b54233d2d9bea7f670a5a80db4b4c27c8368e9f07950832caf476ea811586d6 \
    ORCA_OFFSET=944632 ORCA_LOADER=/lib64/ld-linux-x86-64.so.2 \
    ORCA_SHA256=5f27be4dc9acec221933c8b96061164b14c60a9b440fcc8bbe9083db90bd82c4

FROM snapshot AS appimage-arm64
ENV APPIMAGE=OrcaSlicer_Linux_AppImage_Ubuntu2404_aarch64_V2.5.5.AppImage \
    APPIMAGE_SHA256=7ab490c9a528a418dfbc894c34e933bf6d0678f3277bfc2f313d81507b1c1367 \
    ORCA_OFFSET=936456 ORCA_LOADER=/lib/ld-linux-aarch64.so.1 \
    ORCA_SHA256=f75199256a7be00bd3c318b6fac80d44294090ea818058b5378b1f46c183a74d

FROM appimage-${TARGETARCH} AS extract
RUN apt-get update --error-on=any && apt-get install -y --no-install-recommends \
        squashfs-tools libwebkit2gtk-4.1-0 libgtk-3-0t64 libgl1 libegl1 \
        libopengl0 libgstreamer-plugins-base1.0-0 libsecret-1-0 libmspack0 \
        libavformat61 libavcodec61 libswscale8 libavutil59 libsm6 libice6 \
    && rm -rf /var/lib/apt/lists/*
RUN curl --fail --silent --show-error --location --proto '=https' \
        --connect-timeout 15 --max-time 180 --retry 3 --retry-max-time 300 \
        "https://github.com/OrcaSlicer/OrcaSlicer/releases/download/v2.5.5/$APPIMAGE" -o /input.AppImage \
    && printf '%s  %s\n' "$APPIMAGE_SHA256" /input.AppImage | sha256sum -c
RUN --network=none set -eu; \
    unsquashfs -processors 2 -quiet -offset "$ORCA_OFFSET" -d /tmp/app /input.AppImage \
        bin/orca-slicer lib/python/lib/libpython3.12.so.1.0; \
    install -D -m 0555 /tmp/app/bin/orca-slicer /opt/orca-proof/bin/orca-slicer; \
    printf '%s  %s\n' "$ORCA_SHA256" /opt/orca-proof/bin/orca-slicer | sha256sum -c; \
    "$ORCA_LOADER" --glibc-hwcaps-mask '' --list /tmp/app/bin/orca-slicer > /tmp/closure; \
    while read -r name arrow path rest; do \
        if [ "$arrow" = "=>" ]; then install -m 0444 "$path" "/opt/orca-proof/$name"; fi; \
    done < /tmp/closure; \
    LD_LIBRARY_PATH=/opt/orca-proof "$ORCA_LOADER" --list /opt/orca-proof/bin/orca-slicer

# Export only the runtime, not the download, build tools, or test executables.
FROM snapshot AS orca-runtime
COPY --from=extract /opt/orca-proof /opt/orca-proof

FROM orca-runtime AS proof
ARG LAUNCHER
COPY profiles/ /opt/orca-proof/resources/profiles/
COPY --chmod=0555 slicer-launch ${LAUNCHER}
COPY --chmod=0555 slicer-* orca_sandbox projects-tests /usr/local/bin/
# Let Projects discover the fixture at the release-owned location.
RUN mkdir -p /opt/prism3d && ln -s /opt/orca-proof /opt/prism3d/orca
ENV SLICER_SCRATCH_MIB=256
USER 10001:10001
