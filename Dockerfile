# syntax=docker/dockerfile:1@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183
# The filament catalog (ADR 0018) is pulled from GHCR at the tag and digest pinned in
# docker/filament-catalog.Dockerfile, unless FILAMENT_CATALOG_REFERENCE names another reference.
ARG FILAMENT_CATALOG_REFERENCE=

FROM rust:1-bookworm@sha256:2c873f08f668851095c2df73442a1a3097ba696d5a3ad46b05b52b69cf6b2e19 AS rust-manifests
WORKDIR /src
RUN apt-get update \
    && apt-get install -y --no-install-recommends libseccomp-dev \
    && rm -rf /var/lib/apt/lists/*
COPY Cargo.toml Cargo.lock rust-toolchain.toml ./
COPY --parents crates/*/Cargo.toml shared/*/Cargo.toml host/service/Cargo.toml apps/*/service/Cargo.toml storage/service/Cargo.toml observations/service/Cargo.toml ./
COPY deploy/container/build-dependencies.sh /usr/local/bin/build-dependencies

# Each dependency layer matches the feature resolution of its consumers. Projects
# uses a different TLS provider; the identity example includes Host dev dependencies.
FROM rust-manifests AS rust-source
RUN sh /usr/local/bin/build-dependencies -p prism3d -p filament-service

FROM rust-manifests AS project-deps
RUN sh /usr/local/bin/build-dependencies -p project-service

FROM rust-manifests AS identity-deps
RUN sh /usr/local/bin/build-dependencies -p prism3d-host --example projects_host

# Select the same packages as the dependency build to preserve Cargo's feature
# resolution. --bin needs only that service's sources and the shared libraries.
FROM rust-source AS printer-rust
COPY --parents --exclude=crates/*/tests --exclude=apps/filament/service/api --exclude=host/service/tests --exclude=apps/*/service/tests --exclude=storage/service/tests --exclude=observations/service/tests --exclude=shared/snapshots/tests \
    crates/prism3d crates/host-db crates/identity crates/ai crates/home-assistant crates/filament apps/filament/service crates/contracts \
    host/service apps/printers/service apps/production/service apps/automations/service shared/http shared/home-assistant shared/snapshots storage/service observations/service \
    shared/web/src/hardware-catalog/data.json ./
# Use the release build's version in the host as well as in About. Never trust
# a browser-supplied version, or use the workspace crate version for updates.
ARG VITE_PRISM3D_VERSION
ARG VITE_PRISM3D_PUBLISHED
RUN cargo build --release --locked -p prism3d -p filament-service --bin prism3d

FROM rust-source AS filament-rust
COPY --parents --exclude=crates/*/tests --exclude=apps/filament/service/api --exclude=apps/filament/service/tests --exclude=storage/service/tests --exclude=shared/snapshots/tests \
    apps/filament/service crates/host-db crates/identity crates/ai crates/home-assistant crates/filament crates/contracts \
    host/service shared/http shared/home-assistant shared/snapshots storage/service ./
ARG VITE_PRISM3D_VERSION
ARG VITE_PRISM3D_PUBLISHED
RUN cargo build --release --locked -p prism3d -p filament-service --bin filament-service

# Projects enables another rustls provider. Keep its feature set separate.
FROM project-deps AS project-rust
COPY --parents --exclude=apps/projects/service/tests --exclude=apps/slicer/service/tests --exclude=apps/slicer/service/examples --exclude=crates/contracts/tests --exclude=storage/service/tests --exclude=shared/snapshots/tests \
    apps/projects/service apps/slicer/service crates/contracts shared/snapshots storage/service ./
RUN cargo build --release --locked -p project-service

# Cargo examples also build Host's development dependencies, including Storage
# and test-support, which embeds the Machines PostgreSQL migrations.
FROM identity-deps AS projects-fixture-rust
COPY --parents --exclude=crates/*/tests --exclude=host/service/tests --exclude=storage/service/tests --exclude=shared/snapshots/tests \
    crates/host-db crates/identity crates/ai crates/home-assistant crates/filament crates/contracts crates/test-support \
    host/service shared/http shared/home-assistant shared/snapshots storage/service apps/printers/service/migrations/postgres ./
RUN cargo build --release --locked -p prism3d-host --example projects_host

# Export only the files a runtime consumes. In CI, Bake supplies these stages
# as named contexts from the same run; ordinary builds follow the stages here.
FROM scratch AS workshop-payload
COPY --link --from=printer-rust /src/target/release/prism3d /usr/local/bin/

FROM scratch AS filament-payload
COPY --link --from=filament-rust /src/target/release/filament-service /usr/local/bin/

FROM scratch AS projects-payload
COPY --link --from=project-rust /src/target/release/project-service /usr/local/bin/

FROM scratch AS identity-payload
COPY --link --from=projects-fixture-rust /src/target/release/examples/projects_host /usr/local/bin/projects-host

FROM scratch AS rust-cache
COPY --link --from=workshop-payload / /
COPY --link --from=filament-payload / /
COPY --link --from=projects-payload / /
COPY --link --from=identity-payload / /

FROM oven/bun:1@sha256:01967713f1169462f5d7a800801b3371a1061262bb44b9425a9049cee5d8eed8 AS bun

FROM bun AS web-deps
WORKDIR /src
COPY --parents package.json bun.lock apps/*/web/package.json host/web/package.json shared/web/package.json site/package.json ./
RUN bun install --frozen-lockfile

FROM web-deps AS web
COPY --parents apps/*/web apps/*/help host/web shared/web /src/
ARG VITE_PRISM3D_VERSION
ARG VITE_PRISM3D_BUILD
ARG VITE_PRISM3D_PUBLISHED
ARG VITE_PRISM3D_RELEASE_TAG
RUN bun run build

FROM scratch AS web-payload
COPY --link --from=web /src/host/web/dist-release/ /

# The Open Filament Database (MIT) with its license, for the printer service's filament details.
# The filament catalog does not carry the Bambu filament ids those details are matched by. ADD
# fetches each file again when it changes, so every image carries the data as it was on the day
# it was built.
FROM bun AS ofdb
WORKDIR /src
ADD https://api.openfilamentdatabase.org/json/all.json.gz /src/all.json.gz
ADD https://raw.githubusercontent.com/SimplyPrint/open-filament-database/main/LICENSE /src/LICENSE

# The filament catalog prism3d-app/prism3d-filament-catalog publishes (ADR 0018): catalog.sqlite.gz
# checked against its digests, its manifest, and its license and credits. The reference is read
# from docker/filament-catalog.Dockerfile, so moving the pin there is what takes a new catalog.
FROM ghcr.io/oras-project/oras:v1.5.0@sha256:c5ae490bc6a3a095a6400107134433414bce6bf7f95610eaff1b82d8c935d4d4 AS catalog
ARG FILAMENT_CATALOG_REFERENCE
USER root
RUN apk add --no-cache jq
COPY docker/fetch-catalog.sh /usr/local/bin/fetch-catalog
COPY docker/filament-catalog.Dockerfile /usr/local/share/filament-catalog.Dockerfile
# FILAMENT_CATALOG_REFERENCE reaches the script as an environment variable, as every ARG does.
RUN sh /usr/local/bin/fetch-catalog /usr/local/share/filament-catalog.Dockerfile /catalog

# The printer service keeps only what its filament details show.
FROM bun AS filaments
WORKDIR /src
COPY --from=ofdb /src/all.json.gz /src/LICENSE /src/
COPY scripts/filaments.ts scripts/
RUN bun scripts/filaments.ts /out /src/all.json.gz /src/LICENSE

FROM debian:bookworm-slim@sha256:8fc23199a66929a35c183c2592c022cd5a99f07fd512fc0e1b9cee4b7329fe2c AS runtime
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl \
    && rm -rf /var/lib/apt/lists/*

# Both products carry the same catalog, web assets and licenses. Set web
# permissions here: artifact extraction can leave files readable only by root.
FROM scratch AS filament-assets
COPY --from=catalog /catalog/catalog.sqlite.gz /catalog/manifest.json /usr/share/filament/catalog/
COPY --from=catalog /catalog/licenses/ /usr/share/filament/licenses/
COPY --chmod=a+rX --from=web-payload /filament /usr/share/filament/web
COPY crates/filament/fonts/OFL.txt /usr/share/filament/licenses/figtree-OFL.txt

# Standalone Filament, reached only through its proxy.
FROM runtime AS filament
COPY --link --chmod=0755 --from=filament-payload /usr/local/bin/filament-service /usr/local/bin/
COPY --from=filament-assets /usr/share/filament/ /usr/share/filament/
# Each product checks the catalog using the same loader it uses at startup.
RUN ["filament-service", "check-catalog", "/usr/share/filament/catalog"]
RUN useradd --system --uid 10001 --no-create-home --shell /usr/sbin/nologin filament \
    && install -d -o filament -g filament -m 0700 /var/lib/filament/database
USER filament
# Standalone defaults to loopback unless the deployment supplies a bind address.
ENV FILAMENT_CATALOG=/usr/share/filament/catalog
EXPOSE 8080
ENTRYPOINT ["filament-service"]

# Bundled and standalone Projects are reached only through their trusted proxy.
FROM runtime AS projects
RUN apt-get update \
    && apt-get install -y --no-install-recommends libseccomp2 \
    && rm -rf /var/lib/apt/lists/*
RUN useradd --system --user-group --uid 10001 --no-create-home --shell /usr/sbin/nologin projects \
    && install -d -o projects -g projects -m 0700 \
        /var/lib/project-storage /var/lib/project-storage/library /var/lib/project-storage/slices
COPY --link --chmod=0755 --from=projects-payload /usr/local/bin/project-service /usr/local/bin/
COPY --chmod=a+rX --from=web-payload /projects /usr/share/projects/web
COPY --chmod=a+rX --from=web-payload /projects-standalone /usr/share/projects/standalone-web
USER projects
ENV PROJECT_BIND=0.0.0.0:8080
ENV PROJECT_WEB_ROOT=/usr/share/projects/web
ENV PROJECT_STORAGE_DATA_DIR=/var/lib/project-storage
EXPOSE 8080
ENTRYPOINT ["project-service"]

FROM runtime AS projects-host-fixture
COPY --link --chmod=0755 --from=identity-payload /usr/local/bin/projects-host /usr/local/bin/projects-host
COPY --chmod=a+rX --from=web-payload /projects-standalone/index.html /projects-standalone/login.html /usr/share/projects/standalone-web/
RUN useradd --system --uid 10001 --no-create-home --shell /usr/sbin/nologin projects-host \
    && install -d -o projects-host -g projects-host -m 0700 /var/lib/projects-host/database
USER projects-host
ENV PRISM3D_WEB_ROOT=/usr/share/projects/standalone-web
RUN test -r "$PRISM3D_WEB_ROOT/index.html" && test -r "$PRISM3D_WEB_ROOT/login.html"
ENTRYPOINT ["projects-host"]

# Both workshop images run the same service as an unprivileged user.
FROM runtime AS printer-service
# Timelapse encoding and playback metadata. Device access is still opt-in.
RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg \
    && rm -rf /var/lib/apt/lists/*
COPY deploy/container/entrypoint.sh /entrypoint.sh
COPY --link --chmod=0755 --from=workshop-payload /usr/local/bin/prism3d /usr/local/bin/
COPY --chmod=a+rX --from=web-payload /workshop /app/web/dist
COPY --chmod=a+rX --from=web-payload /projects/index.html /projects/with-workflow.html /app/web/dist/projects/
COPY --from=filaments /out/ /usr/share/prism3d/
COPY --from=filament-assets /usr/share/filament/ /usr/share/filament/
RUN chmod +x /entrypoint.sh \
    && useradd --system --uid 10001 --no-create-home --shell /usr/sbin/nologin prism3d \
    && install -d -o prism3d -g prism3d -m 0700 /var/lib/prism3d/settings /var/lib/prism3d/database \
        /var/lib/prism3d/storage /var/lib/prism3d/storage/clips
USER prism3d
RUN ["prism3d", "check-filament-catalog", "/usr/share/filament/catalog"]
ENV PRISM3D_WEB_ROOT=/app/web/dist
RUN test -r "$PRISM3D_WEB_ROOT/projects/index.html" && test -r "$PRISM3D_WEB_ROOT/projects/with-workflow.html"
ENV PRISM3D_BIND=0.0.0.0:8080
ENV PRISM3D_FILAMENTS=/usr/share/prism3d/filaments.json
ENV FILAMENT_CATALOG=/usr/share/filament/catalog
ENV FILAMENT_WEB_ROOT=/usr/share/filament/web
EXPOSE 8080
ENTRYPOINT ["/entrypoint.sh"]

# Keep the existing Compose target for USB and test-pattern deployments.
FROM printer-service AS prism3d-usb

FROM printer-service AS prism3d
