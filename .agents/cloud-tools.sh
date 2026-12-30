#!/bin/sh
# Tools for developing Prism3D on a Delta Cloud Runner (Debian 12, x86-64).
# .agents/setup runs this before each task; installs are skipped once complete.
set -eu

# Change nothing anywhere else: not on a contributor's machine or a Personal Runner.
# Cloud Runners are E2B sandboxes.
command -v apt-get >/dev/null && command -v sudo >/dev/null || exit 0
[ -e /.e2b ] && [ "$(uname -m)" = x86_64 ] || exit 0
grep -qx 'VERSION_CODENAME=bookworm' /etc/os-release || exit 0

agents=$(cd "$(dirname "$0")" && pwd)

# Keep these in step with CI: .github/actions/ci-rust and ci-bun, tools/ci/checks.py,
# tools/ci/check_steps.py and mise.toml.
rust=1.101.0
node=24.22.1
bun=1.4.4
just=1.59.0
helm=3.19.4
oasdiff=1.46.0
cargo_llvm_cov=0.9.4
rustup=1.29.4
uv=0.14.0
yq=4.55.1 # GitHub's runner images carry it; the tooling tests call it.
debian_snapshot=20261228T000000Z

# name version~suffix sha256, from download.docker.com's signed package index.
docker_packages="
containerd.io 2.4.3-1~debian.12~bookworm c33a2fcf3d6bab55bf49567d0455dd463b8a0058eea71f45590261c03e0f1a14
docker-ce 29.10.2-1~debian.12~bookworm 925975d8da0200d614bef652c25d72a4734077be4e24a28acceccc9c8c8776d8
docker-ce-cli 29.10.2-1~debian.12~bookworm a6e5b68281f6410909cb248cfd11d934a4824f2aa69763b32c580c7a6c12f16a
docker-buildx-plugin 0.39.1-1~debian.12~bookworm b49243d2b4ee56176c298c65a6766ce472a2186bc0c10ab9a5fb80e85f39b87c
docker-compose-plugin 5.8.1-1~debian.12~bookworm cfb1c14e163b075f772f47c612ce703e8fc7d5db0bd827e1920ce35646f9b1a4
"

# Build and lint tools, then what Playwright's Chromium needs on Debian 12.
debian_packages="
    acl build-essential ca-certificates curl libseccomp-dev pkg-config shellcheck unzip xz-utils
    fonts-freefont-ttf fonts-ipafont-gothic fonts-liberation fonts-noto-color-emoji fonts-tlwg-loma-otf
    fonts-unifont fonts-wqy-zenhei libasound2 libatk-bridge2.0-0 libatk1.0-0 libatspi2.0-0 libcairo2
    libcups2 libdbus-1-3 libdrm2 libfontconfig1 libfreetype6 libgbm1 libglib2.0-0 libnspr4 libnss3
    libpango-1.0-0 libx11-6 libxcb1 libxcomposite1 libxdamage1 libxext6 libxfixes3 libxkbcommon0
    libxrandr2 xfonts-scalable xvfb
"

fetch() { # url sha256 file
    curl -fsSL --retry 3 -o "$3" "$1"
    echo "$2  $3" | sha256sum -c - >/dev/null
}

apt_snapshot() {
    # Resolve from the snapshot only, leaving the machine's own apt sources alone.
    sudo env DEBIAN_FRONTEND=noninteractive apt-get -qq \
        -o "Dir::Etc::sourcelist=$tmp/snapshot.list" -o Dir::Etc::sourceparts=- \
        -o "Dir::State::lists=$tmp/lists" -o Acquire::Check-Valid-Until=false -o Acquire::Retries=3 "$@"
}

install_packages() {
    archive=http://snapshot.debian.org/archive
    key=/usr/share/keyrings/debian-archive-keyring.gpg
    printf 'deb [signed-by=%s] %s/%s/%s %s main\n' \
        "$key" "$archive" debian "$debian_snapshot" bookworm \
        "$key" "$archive" debian "$debian_snapshot" bookworm-updates \
        "$key" "$archive" debian-security "$debian_snapshot" bookworm-security >"$tmp/snapshot.list"
    # apt downloads as its own user, which needs to reach the list directory.
    chmod 755 "$tmp"
    mkdir -p "$tmp/lists/partial"
    # shellcheck disable=SC2086 # one package per word
    set -- $debian_packages
    while read -r name version sha; do
        [ -n "$name" ] || continue
        fetch "https://download.docker.com/linux/debian/dists/bookworm/pool/stable/amd64/${name}_${version}_amd64.deb" \
            "$sha" "$tmp/$name.deb"
        set -- "$@" "$tmp/$name.deb"
    done <<PACKAGES
$docker_packages
PACKAGES
    apt_snapshot update
    apt_snapshot install -y --no-install-recommends "$@" >/dev/null
}

install_rust() {
    fetch "https://static.rust-lang.org/rustup/archive/$rustup/x86_64-unknown-linux-gnu/rustup-init" \
        dd881cd289f588cae10e098b675fe77e2dc66cba7246a2ef2381f33a0f363c13 "$tmp/rustup-init"
    chmod +x "$tmp/rustup-init"
    "$tmp/rustup-init" -y --quiet --no-modify-path --profile minimal \
        --default-toolchain "$rust" -c rustfmt -c clippy -c llvm-tools-preview >/dev/null
    for proxy in cargo cargo-clippy cargo-fmt rustc rustdoc rustfmt rustup; do
        sudo ln -sf "${CARGO_HOME:-$HOME/.cargo}/bin/$proxy" /usr/local/bin/
    done
}

install_binaries() {
    github=https://github.com
    fetch "https://nodejs.org/dist/v$node/node-v$node-linux-x64.tar.xz" 6c172a9ab6718f7b801fb5a7bd486af2ee5e32758086a04b84fcce2aa77095e6 "$tmp/node.tar.xz"
    sudo rm -rf /usr/local/lib/prism3d-node
    sudo mkdir -p /usr/local/lib/prism3d-node
    sudo tar -xJf "$tmp/node.tar.xz" -C /usr/local/lib/prism3d-node --strip-components=1
    for name in node npm npx corepack; do
        sudo ln -sfn "/usr/local/lib/prism3d-node/bin/$name" "/usr/local/bin/$name"
    done

    fetch "$github/oven-sh/bun/releases/download/bun-v$bun/bun-linux-x64.zip" bf8ccbfb2b0b80159e0f9a6d15c55317add8077534dbc6130a3edb52fccb395c "$tmp/bun.zip"
    unzip -q "$tmp/bun.zip" -d "$tmp"
    sudo install -m 0755 "$tmp/bun-linux-x64/bun" /usr/local/bin/bun
    sudo ln -sf bun /usr/local/bin/bunx

    fetch "$github/casey/just/releases/download/$just/just-$just-x86_64-unknown-linux-musl.tar.gz" \
        409044617b6f06517c1035e55ca38c8c856ff8b650e41bc2aa1ef82d5903a23e "$tmp/just.tar.gz"
    fetch "$github/astral-sh/uv/releases/download/$uv/uv-x86_64-unknown-linux-gnu.tar.gz" 5ef099434875a9c9178db4c6d058b829f9b0619aaf9258ee38dec848acc216b9 "$tmp/uv.tar.gz"
    fetch "$github/taiki-e/cargo-llvm-cov/releases/download/v$cargo_llvm_cov/cargo-llvm-cov-x86_64-unknown-linux-musl.tar.gz" \
        bbb821cd0a04d712d80a667724b86139373fdf534e51cdbf158ece6d90613267 "$tmp/llvm-cov.tar.gz"
    fetch "$github/mikefarah/yq/releases/download/v$yq/yq_linux_amd64" \
        6e92be74575f4a03255b0aff9f7fcba37071a26c955387d4f62ca21ed4e190e9 "$tmp/yq"
    fetch "https://get.helm.sh/helm-v$helm-linux-amd64.tar.gz" \
        759c656fbd9c11e6a47784ecbeac6ad1eb16a9e76d202e51163ab78504848862 "$tmp/helm.tar.gz"
    fetch "$github/oasdiff/oasdiff/releases/download/v$oasdiff/oasdiff_${oasdiff}_linux_amd64.tar.gz" \
        f426537c8798109d096d2b72e63b02bfcc1de03f3b732c215032b872f76b39c9 "$tmp/oasdiff.tar.gz"
    tar -xzf "$tmp/helm.tar.gz" -C "$tmp" --strip-components=1 linux-amd64/helm
    tar -xzf "$tmp/oasdiff.tar.gz" -C "$tmp" oasdiff
    tar -xzf "$tmp/just.tar.gz" -C "$tmp" just
    tar -xzf "$tmp/uv.tar.gz" -C "$tmp" --strip-components=1
    tar -xzf "$tmp/llvm-cov.tar.gz" -C "$tmp" cargo-llvm-cov
    sudo install -m 0755 "$tmp/just" "$tmp/uv" "$tmp/uvx" "$tmp/cargo-llvm-cov" "$tmp/yq" \
        "$tmp/helm" "$tmp/oasdiff" /usr/local/bin/
}

install_repowise() {
    venv=$HOME/.local/share/prism3d-repowise
    uv venv --quiet --clear --python /usr/bin/python3 "$venv"
    VIRTUAL_ENV=$venv uv pip sync --quiet --require-hashes --only-binary :all: \
        "$agents/repowise-requirements.txt"
    sudo ln -sf "$venv/bin/repowise" /usr/local/bin/repowise
}

# A change to this script or the lock reinstalls on an existing snapshot.
stamp=/var/lib/prism3d-agent-tools/$(cat "$0" "$agents/repowise-requirements.txt" | sha256sum | cut -d' ' -f1)
if [ ! -e "$stamp" ]; then
    tmp=$(mktemp -d)
    trap 'sudo rm -rf "$tmp"' EXIT
    install_packages
    install_rust
    install_binaries
    install_repowise
    sudo mkdir -p "${stamp%/*}"
    sudo touch "$stamp"
fi

# rust-toolchain.toml says "stable"; build with the version CI uses instead.
rustup override set "$rust" --path "$(dirname "$agents")" >/dev/null 2>&1
# The daemon may be stopped on a new or restored runner, and this session predates
# any docker group membership.
sudo systemctl start docker
sudo setfacl -m "u:$(id -un):rw" /var/run/docker.sock
