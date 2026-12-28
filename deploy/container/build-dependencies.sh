#!/bin/sh
set -eu

# Only manifests are present in this build stage. Cargo parses every workspace
# member, including packages outside the selected binary's dependency graph.
for crate in crates/* shared/* host/service apps/*/service apps/slicer/engine storage/service observations/service; do
    mkdir "$crate/src"
    touch "$crate/src/lib.rs"
done
for service in crates/prism3d apps/filament/service apps/projects/service; do
    echo 'fn main() {}' > "$service/src/main.rs"
done
mkdir host/service/examples
echo 'fn main() {}' > host/service/examples/projects_host.rs
cargo build --release --locked "$@"

# Do not trust checkout timestamps to invalidate a placeholder. Keep the real
# manifests and make any missing source dependency fail at compile time.
cargo clean --release -p prism3d -p printer-service -p production-service -p automations-service \
    -p prism3d-host -p prism3d-host-db -p prism3d-identity -p prism3d-ai \
    -p prism3d-home-assistant -p prism3d-home-assistant-protocol -p prism3d-http \
    -p filament -p filament-service -p project-service -p slicer-service -p prism3d-storage \
    -p prism3d-observations -p prism3d-contracts -p prism3d-snapshots -p test-support
rm host/service/examples/projects_host.rs
for crate in crates/* shared/* host/service apps/*/service apps/slicer/engine storage/service observations/service; do
    rm -f "$crate/src/main.rs"
    echo 'compile_error!("missing service build input in Dockerfile");' > "$crate/src/lib.rs"
done
