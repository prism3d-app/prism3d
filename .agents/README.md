# Checkout setup

`prepare` runs for local managed checkouts. It installs nothing.

`setup` runs before Cloud Runner tasks, including CI notifications that do not
need any tools. It runs [`cloud-tools.sh`](cloud-tools.sh), which does nothing
except on a Cloud Runner. There it installs, once per snapshot:

- Docker Engine with Buildx and Compose;
- the Rust version CI uses, with rustfmt, Clippy and `cargo-llvm-cov`;
- Node, Bun, `just`, `uv`, `yq`, Helm, `oasdiff`, ShellCheck and the Repowise CLI;
- `libseccomp-dev` and the system libraries Playwright's Chromium needs.

Each task also starts Docker. A failed install only warns, so the thread still
starts; rerun `.agents/setup` to retry. Neither hook reads credentials or
contacts a workshop.

Downloads are pinned by SHA-256, Debian packages by snapshot and Repowise by
[`repowise-requirements.txt`](repowise-requirements.txt). When CI moves a version,
change it in `cloud-tools.sh` too. To update the lock, set the new version and run:

```sh
echo repowise==0.66.0 | uv pip compile - --generate-hashes --python-version 3.11 \
  --python-platform x86_64-unknown-linux-gnu -o .agents/repowise-requirements.txt
```

Cloud Runner disks are small for this workspace. Build and test by package, and
run `cargo clean` when a full `target/` is no longer needed.

Elsewhere, install the toolchain in [`rust-toolchain.toml`](../rust-toolchain.toml)
and Bun. [`just setup`](../docs/development/ci.md#local-shortcuts) checks Cargo and
rustc before installing the locked web dependencies.
