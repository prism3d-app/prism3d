"""Run selected CI checks, including tool downloads and disposable Docker checks."""

import json
import os
import sys
from collections.abc import Sequence
from pathlib import Path
from tempfile import TemporaryDirectory

from tools.ci.check_inputs import CHECKS
from tools.ci.check_steps import JOBS, selected_steps
from tools.process import ROOT, ToolError, exit_status, run

HELM_ARCHIVE = "helm-v3.19.4-linux-amd64.tar.gz"
HELM_SHA256 = "759c656fbd9c11e6a47784ecbeac6ad1eb16a9e76d202e51163ab78504848862"


def prepare(job: str, checks: set[str], temp: Path, env: dict[str, str]) -> None:
    """Supply missing runner tools. ShellCheck and oasdiff are installed by their own steps."""
    python_tests = job == "scripts" and "python" in checks
    if python_tests or (job == "lint" and checks & {"api", "biome-config"}):
        run(["sudo", "apt-get", "update"])
        run(["sudo", "apt-get", "install", "-y", "--no-install-recommends", "pipx"])
    if python_tests or (job == "package" and checks & {"workshop-package", "filament-package", "project-storage"}):
        run(["curl", "-fsSL", f"https://get.helm.sh/{HELM_ARCHIVE}", "-o", HELM_ARCHIVE], cwd=temp)
        run(["sha256sum", "--check"], cwd=temp, stdin=f"{HELM_SHA256}  {HELM_ARCHIVE}\n")
        run(["tar", "-xzf", HELM_ARCHIVE, "linux-amd64/helm"], cwd=temp)
        env["PATH"] = f"{temp}/linux-amd64:{env['PATH']}"


def run_job(job: str) -> None:
    """Run each selected step in its own shell, stopping on the first failure."""
    if "CHECKS" not in os.environ or (job == "lint" and "WEB_OWNERS" not in os.environ):
        raise ToolError(f"Missing selection for CI job {job}")
    checks = set(json.loads(os.environ["CHECKS"]))
    if unknown := checks - CHECKS:
        raise ToolError(f"Unknown checks: {sorted(unknown)}")
    web = bool(json.loads(os.environ.get("WEB_OWNERS", "[]")))
    chosen = selected_steps(job, checks, web)
    with TemporaryDirectory() as temp:
        env = {**os.environ, "RUNNER_TEMP": temp}
        prepare(job, checks, Path(temp), env)
        for step in chosen:
            print(step.name, flush=True)
            command = ["bash", "-eo", "pipefail", "-c", step.command]
            run(command, cwd=ROOT / step.directory, env=env)


def main(argv: Sequence[str]) -> int:
    if len(argv) != 1 or argv[0] not in JOBS:
        print("Usage: python3 -m tools.ci.checks scripts|lint|package", file=sys.stderr)
        return 2
    return exit_status(lambda: run_job(argv[0]))


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
