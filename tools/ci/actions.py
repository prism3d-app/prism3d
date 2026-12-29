"""Set up runners and select, run and verify the GitHub Actions repository checks."""

import json
import os
import sys
import time
from collections.abc import Mapping, Sequence
from pathlib import Path
from tempfile import TemporaryDirectory

from tools.ci import rust_shards, web_checks
from tools.ci.changes import FULL, Selection, merge_selection
from tools.ci.check_steps import LINT
from tools.ci.coverage import reports
from tools.ci.coverage.owners import read_owners, select
from tools.ci.pr_merge import tested_merge
from tools.e2e import images
from tools.process import ToolError, exit_status, output, run


def emit(values: Mapping[str, str]) -> None:
    with Path(os.environ["GITHUB_OUTPUT"]).open("a") as outputs:
        for key, value in values.items():
            print(f"{key}={value}", file=outputs)


def measurement_outputs(plan: Selection) -> dict[str, str]:
    cells = list(rust_shards.cells(sorted(plan.rust_lanes)))
    return plan.outputs() | {"rust-cells": json.dumps(cells)}


def browser_name(app: str, engine: str) -> str:
    return f"{app}-{engine}" if app == "cad" else app


def browser_cells(plan: Selection) -> list[dict[str, str]]:
    return [
        {"app": app, "engine": engine, "name": browser_name(app, engine)}
        for app in sorted(plan.browser)
        for engine in web_checks.engines(app)
    ]


def selection() -> None:
    if os.environ["GITHUB_EVENT_NAME"] in ("push", "workflow_dispatch"):
        if (
            os.environ["GITHUB_REF"] != "refs/heads/main"
            or output(["git", "rev-parse", "HEAD"]).strip() != os.environ["GITHUB_SHA"]
        ):
            raise ToolError("Expected the exact main coverage checkout")
        emit(measurement_outputs(FULL))
        return
    plan = merge_selection(os.environ)
    emit(
        measurement_outputs(plan)
        | {
            "base": tested_merge(os.environ).base_sha,
            "browser-cells": json.dumps(browser_cells(plan)),
            "image-groups": json.dumps(images.groups(plan.sandboxes)),
            "sandbox-suites": json.dumps(images.families(plan.sandboxes)),
            "rust-checks": json.dumps(bool(plan.rust_lint)),
            "lint-bun": json.dumps(bool(plan.web or plan.checks & (LINT.keys() - {"workflows"}))),
        }
    )
    for check, module in (("migrations", "migration_numbers"), ("docs", "docs")):
        if check in plan.checks:
            run([sys.executable, "-B", "-m", f"tools.ci.{module}"])


def pack() -> None:
    temp = Path(os.environ["RUNNER_TEMP"])
    owners = os.environ["COVERAGE_OWNERS"]
    flags = select(owners, read_owners())
    inputs = []
    if any(owner.language == "rust" for owner in flags):
        inputs.extend(["--rust", "lcov.info"])
    if any(owner.language == "web" for owner in flags):
        inputs.extend(["--web-root", str(temp / "web-inputs")])
    if reports.main(["pack", "--owners", owners, "--out", str(temp / "owner-coverage"), *inputs]):
        raise ToolError("Coverage assembly failed")


def require_jobs(required: Mapping[str, bool], jobs: Mapping[str, str]) -> None:
    errors = []
    for name in sorted(required.keys() | jobs.keys()):
        expected = ("success" if required[name] else "skipped") if name in required else "not scheduled"
        if jobs.get(name) != expected:
            errors.append(f"{name}: expected {expected}, got {jobs.get(name, 'missing')}")
    if errors:
        raise ToolError("\n".join(errors))


def job_results() -> dict[str, str]:
    return {key: job["result"] for key, job in json.loads(os.environ["JOBS"]).items()}


# Two fetches including TERM grace periods take at most 230s of the five-minute step.
APT_UPDATE_LIMIT = "45s"
APT_DOWNLOAD_LIMIT = "60s"
APT_KILL_GRACE = "5s"


def apt_step(phase: str, command: Sequence[str]) -> None:
    start = time.monotonic()
    print(f"::group::apt-get {phase}", flush=True)
    try:
        run(["sudo", *command])
    finally:
        print(f"::endgroup::\napt-get {phase} took {time.monotonic() - start:.1f}s", flush=True)


def fetch_packages(apt: Sequence[str], packages: Sequence[str]) -> None:
    # Per-read timeouts alone never fire on a slow mirror that keeps sending bytes.
    timeout = ["timeout", f"--kill-after={APT_KILL_GRACE}"]
    fetch = [*apt, "-o", "Acquire::Retries=0", "-o", "Acquire::http::Timeout=30"]
    apt_step("update", [*timeout, APT_UPDATE_LIMIT, *fetch, "update", "--error-on=any"])
    apt_step("download", [*timeout, APT_DOWNLOAD_LIMIT, *fetch, "install", "--download-only", *packages])


def ubuntu_archive(directory: Path) -> list[str]:
    source = directory / "ubuntu.sources"
    source.write_text(
        "Types: deb\n"
        "URIs: https://archive.ubuntu.com/ubuntu/\n"
        "Suites: noble noble-updates noble-security\n"
        "Components: main universe\n"
        "Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg\n"
    )
    return [
        "apt-get",
        "-o",
        f"Dir::Etc::sourcelist={source}",
        "-o",
        "Dir::Etc::sourceparts=-",
        "-o",
        "APT::Get::List-Cleanup=0",
    ]


def rust_native(cell: str = "") -> None:
    """Only printer tests and the shard running the camera suite need real codecs."""
    packages = ["build-essential", "pkg-config", "libssl-dev", "libseccomp-dev", "cmake"]
    if cell == "printers" or "camera" in rust_shards.GROUPS["prism3d"].get(cell, set()):
        packages.append("ffmpeg")
    args = ["-y", "--no-install-recommends", *packages]
    with TemporaryDirectory(dir=os.environ["RUNNER_TEMP"]) as temp:
        apt = ["apt-get"]
        try:
            fetch_packages(apt, args)
        except ToolError as error:
            print(f"::warning::Package fetch failed ({error}); switching to archive.ubuntu.com", flush=True)
            apt = ubuntu_archive(Path(temp))
            fetch_packages(apt, args)
        apt_step("install", [*apt, "install", "--no-download", *args])


def rust_checks() -> None:
    owners = json.loads(os.environ["RUST_LINT"])
    if owners:
        run([sys.executable, "-B", "-m", "tools.ci.rust_owners", "lint", *owners])
        run([sys.executable, "-B", "-m", "tools.ci.ratchet", "clippy", "--owner", *owners])


def rust_test(cell: str) -> None:
    if cell == "slicer-engine" and os.environ["GITHUB_EVENT_NAME"] == "pull_request":
        run(["rustup", "target", "add", "wasm32-unknown-unknown"])
        run(["cargo", "build", "--locked", "-p", "slicer-engine", "--tests", "--target", "wasm32-unknown-unknown"])
    rust_shards.test(cell, Path(os.environ["RUNNER_TEMP"]) / "rust")


def receipt(name: str) -> None:
    # Names come from a selected matrix cell, not a path in the PR diff.
    if not name or not all(char in "abcdefghijklmnopqrstuvwxyz-" for char in name):
        raise ToolError("Invalid receipt name")
    (Path(os.environ["RUNNER_TEMP"]) / name).write_text(os.environ["GITHUB_SHA"] + "\n")


def required_jobs(plan: Selection) -> dict[str, bool]:
    return {
        "changes": True,
        "tooling": bool(plan.tool_jobs),
        "rust-checks": bool(plan.rust_lint),
        "measured": bool(plan.coverage),
        "coverage": bool(plan.coverage),
        "app-browser": bool(plan.browser),
        **images.jobs(plan.sandboxes),
        "visual-report": plan.visual,
    }


def verify(plan: Selection, jobs: Mapping[str, str], receipts: Path, sha: str) -> None:
    require_jobs(required_jobs(plan), jobs)
    expected_files = {*(f"browser-{cell['name']}" for cell in browser_cells(plan)), *plan.sandboxes}
    if expected_files or receipts.exists():
        reports.entries(receipts, expected_files)
    for name in sorted(expected_files):
        path = receipts / name
        if not path.is_file() or path.is_symlink() or path.read_text() != sha + "\n":
            raise ToolError(f"{name}: missing completion receipt for {sha}")


def gate() -> None:
    receipts = Path(os.environ["RUNNER_TEMP"]) / "receipts"
    verify(merge_selection(os.environ), job_results(), receipts, os.environ["GITHUB_SHA"])


def dispatch(argv: Sequence[str]) -> None:
    match argv:
        case ["select"]:
            selection()
        case ["rust-native"]:
            rust_native()
        case ["rust-native", cell]:
            rust_native(cell)
        case ["rust-snapshot"]:
            rust_shards.snapshot()
        case ["rust-test", cell]:
            rust_test(cell)
        case ["rust-report"]:
            rust_shards.report(json.loads(os.environ["RUST_LANES"]), Path(os.environ["RUNNER_TEMP"]) / "rust")
        case ["pack"]:
            pack()
        case ["coverage-producers"]:
            rust = bool(json.loads(os.environ["RUST_LANES"]))
            web = bool(json.loads(os.environ["WEB_OWNERS"]))
            require_jobs({"rust": rust, "web": web, "release": web}, job_results())
        case ["rust-checks"]:
            rust_checks()
        case ["browser"]:
            app = os.environ["PRISM3D_BROWSER_APP"]
            engine = os.environ["CI_BROWSER_ENGINE"]
            web_checks.browser(app, engine)
            receipt("browser-" + browser_name(app, engine))
        case ["web-release"]:
            main = os.environ["GITHUB_EVENT_NAME"] in ("push", "workflow_dispatch")
            plan = FULL if main else merge_selection(os.environ)
            web_checks.release(plan, Path(os.environ["RUNNER_TEMP"]) / "web-inputs", main=main)
        case ["receipt", name]:
            receipt(name)
        case ["gate"]:
            gate()
        case _:
            raise ToolError(f"Unknown Actions command: {argv}")


if __name__ == "__main__":
    sys.exit(exit_status(lambda: dispatch(sys.argv[1:])))
