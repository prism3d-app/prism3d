"""Run the real Orca Rust tests in a disposable offline native container."""

import os
import platform
import re
import shutil
import subprocess
from collections.abc import Sequence
from pathlib import Path
from tempfile import TemporaryDirectory

from tools.ci import orca_u1_inputs
from tools.ci.rust_fixtures import owned_container
from tools.process import ROOT, ToolError, output, run

DOCKERFILE = ROOT / "docker/orca-proof.Dockerfile"
PROJECTS = "slicing::tests::orca::projects_slices_verified_plates_with_real_orca_without_offering_u1"
STOCK = "slicing::tests::orca::stock::release_registers_the_verified_u1_and_honors_orca_opt_out"
PROFILE = re.compile(r"orca-proof-(?:direct|projects|library)-[0-9]+-[0-9]+(?:_[0-9]+)?\.profraw")


def architecture(machine: str, daemon: str) -> None:
    """Require matching native Linux architectures, never a Docker platform override."""
    aliases = {"amd64": "x86_64", "arm64": "aarch64"}
    expected, actual = aliases.get(machine, machine), aliases.get(daemon, daemon)
    if expected not in {"x86_64", "aarch64"} or actual != expected:
        raise ToolError(f"Orca proof requires a matching native Docker Linux architecture: {machine}, {daemon}")


def container_options() -> list[str]:
    """Give the real launcher its normal kernel constraints and private scratch."""
    return [
        "--network",
        "none",
        "--read-only",
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges",
        "--cgroupns",
        "private",
        "--cpus",
        "2",
        "--memory",
        "4g",
        "--pids-limit",
        "128",
        "--tmpfs",
        "/run/slicer:size=256m,uid=10001,gid=10001,mode=0700,noexec,nosuid,nodev",
        # Only Projects and the instrumented harness can write their own tmpfs;
        # Landlock keeps these mounts away from the child.
        "--tmpfs",
        "/tmp:size=1g,mode=1777,noexec,nosuid,nodev",
        "--tmpfs",
        "/coverage:size=256m,uid=10001,gid=10001,mode=0700,noexec,nosuid,nodev",
    ]


def collect(container: str, directory: Path, *, library: bool = False) -> None:
    names = output(["docker", "exec", container, "ls", "-1", "/coverage"]).splitlines()
    if not names or any(PROFILE.fullmatch(name) is None for name in names):
        raise ToolError("The offline Orca proof produced invalid coverage filenames")
    for suite in ("direct", "projects", "library") if library else ("direct", "projects"):
        if not any(name.startswith(f"orca-proof-{suite}-") for name in names):
            raise ToolError(f"The offline Orca {suite} proof produced no coverage")
    for name in names:
        path = directory / name
        with path.open("xb") as file:
            subprocess.run(["docker", "exec", container, "cat", f"/coverage/{name}"], stdout=file, check=True)
        if path.stat().st_size == 0:
            raise ToolError(f"Empty offline Orca coverage profile: {name}")


def build_image(image: str, launcher: Path, context: Path) -> None:
    command: list[str | Path] = ["docker", "build", "-f", DOCKERFILE, "--build-arg", f"LAUNCHER={launcher}"]
    if runtime := os.environ.get("PRISM3D_ORCA_RUNTIME"):
        # Use only the image loaded on this runner. Never resolve a missing tag
        # against a registry or let the cache builder see the test executables.
        run(["docker", "image", "inspect", runtime], capture=True)
        command.extend(
            ["--builder", "default", "--network", "none", "--build-context", f"orca-runtime=docker-image://{runtime}"]
        )
    run([*command, "-t", image, context])


def prove(launcher: Path, direct: Path, projects: Path, directory: Path, *, library: Path | None = None) -> None:
    """Use the actual Cargo test binaries, never a wrapper or mocked slicer."""
    architecture(platform.machine(), output(["docker", "info", "--format", "{{.Architecture}}"]).strip())
    with owned_container("orca-proof") as nonce, TemporaryDirectory() as folder:
        context = Path(folder)
        shutil.copyfile(DOCKERFILE.with_suffix(".sources"), context / "orca-proof.sources")
        profiles = context / "profiles"
        profiles.mkdir()
        for binary, name in [(launcher, "slicer-launch"), (direct, "orca_sandbox"), (projects, "projects-tests")]:
            shutil.copyfile(binary, context / name)
        if library:
            shutil.copyfile(library, context / "slicer-service-tests")
            orca_u1_inputs.stage(profiles)
        image = f"prism3d-orca-proof-{nonce}"
        try:
            build_image(image, launcher, context)
            container = output(
                [
                    "docker",
                    "create",
                    "--label",
                    f"prism3d.test-orca-proof={nonce}",
                    *container_options(),
                    image,
                    "sleep",
                    "infinity",
                ],
            ).strip()
            run(["docker", "start", container])
            if library:
                execute(
                    container,
                    "library",
                    ["/usr/local/bin/slicer-service-tests", "--include-ignored", "--test-threads=1"],
                )
            # The Actions shard runs the whole direct harness here. The unsharded
            # owner command has already run its regular tests through Cargo.
            mode = "--include-ignored" if library else "--ignored"
            execute(container, "direct", ["/usr/local/bin/orca_sandbox", mode])
            execute(container, "projects", ["/usr/local/bin/projects-tests", "--ignored", "--exact", PROJECTS])
            if library:
                execute(container, "projects", ["/usr/local/bin/projects-tests", "--ignored", "--exact", STOCK])
            collect(container, directory, library=library is not None)
        finally:
            # The labeled holder is removed by owned_container if a command
            # fails before Docker reports its ID. Do not touch another image.
            ids = output(["docker", "ps", "-aq", "--filter", f"label=prism3d.test-orca-proof={nonce}"]).splitlines()
            if ids:
                run(["docker", "rm", "-fv", *ids])
            run(["docker", "image", "rm", image], capture=True, check=False)


def execute(container: str, suite: str, arguments: Sequence[str]) -> None:
    command = [
        "docker",
        "exec",
        "--env",
        f"LLVM_PROFILE_FILE=/coverage/orca-proof-{suite}-%p-%m.profraw",
        container,
        *arguments,
    ]
    # Do not pass the owner's credentials in an env file, command argument or mount.
    run(command)
