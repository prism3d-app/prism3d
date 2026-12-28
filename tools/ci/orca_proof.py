"""Run the real Orca Rust tests in a disposable offline native container."""

import platform
import re
import shutil
import subprocess
from collections.abc import Sequence
from pathlib import Path
from tempfile import TemporaryDirectory

from tools.ci.rust_fixtures import owned_container
from tools.process import ROOT, ToolError, output, run

DOCKERFILE = ROOT / "docker/orca-proof.Dockerfile"
PROJECTS = "slicing::tests::orca::projects_slices_verified_plates_with_real_orca_without_offering_u1"
PROFILE = re.compile(r"orca-proof-(?:direct|projects)-[0-9]+-[0-9]+(?:_[0-9]+)?\.profraw")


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


def collect(container: str, directory: Path) -> None:
    names = output(["docker", "exec", container, "ls", "-1", "/coverage"]).splitlines()
    if not names or any(PROFILE.fullmatch(name) is None for name in names):
        raise ToolError("The offline Orca proof produced invalid coverage filenames")
    for suite in ("direct", "projects"):
        if not any(name.startswith(f"orca-proof-{suite}-") for name in names):
            raise ToolError(f"The offline Orca {suite} proof produced no coverage")
    for name in names:
        path = directory / name
        with path.open("xb") as file:
            subprocess.run(["docker", "exec", container, "cat", f"/coverage/{name}"], stdout=file, check=True)
        if path.stat().st_size == 0:
            raise ToolError(f"Empty offline Orca coverage profile: {name}")


def prove(launcher: Path, direct: Path, projects: Path, directory: Path) -> None:
    """Use the actual Cargo test binaries, never a wrapper or mocked slicer."""
    architecture(platform.machine(), output(["docker", "info", "--format", "{{.Architecture}}"]).strip())
    with owned_container("orca-proof") as nonce, TemporaryDirectory() as folder:
        context = Path(folder)
        for binary, name in [(launcher, "slicer-launch"), (direct, "orca_sandbox"), (projects, "projects-tests")]:
            shutil.copyfile(binary, context / name)
        image = f"prism3d-orca-proof-{nonce}"
        try:
            run(["docker", "build", "-f", DOCKERFILE, "--build-arg", f"LAUNCHER={launcher}", "-t", image, context])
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
            execute(container, "direct", ["/usr/local/bin/orca_sandbox", "--ignored"])
            execute(container, "projects", ["/usr/local/bin/projects-tests", "--ignored", "--exact", PROJECTS])
            collect(container, directory)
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
