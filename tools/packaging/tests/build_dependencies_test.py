"""Exercise the dependency-only Docker stage without compiling a workspace."""

import os
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

from tools.process import ROOT, run

SCRIPT = ROOT / "deploy/container/build-dependencies.sh"
CRATES = (
    "crates/prism3d",
    "crates/test-support",
    "shared/http",
    "host/service",
    "apps/filament/service",
    "apps/projects/service",
    "apps/slicer/service",
    "storage/service",
    "observations/service",
)
CARGO = """#!/bin/sh
set -eu
case "$1" in
    build)
        test -f host/service/examples/projects_host.rs
        test -f crates/prism3d/src/main.rs
        test -f apps/filament/service/src/main.rs
        test -f apps/projects/service/src/main.rs
        printf '%s\\n' "$@" > build
        ;;
    clean)
        printf '%s\\n' "$@" > clean
        ;;
    *) exit 1 ;;
esac
if [ "$1" = "$FAIL" ]; then exit 42; fi
"""


class DependencyStage(unittest.TestCase):
    def setUp(self) -> None:
        self.root = Path(self.enterContext(TemporaryDirectory()))
        for path in CRATES:
            (self.root / path).mkdir(parents=True)
            (self.root / path / "Cargo.toml").touch()
        tool = self.root / "cargo"
        tool.write_text(CARGO)
        tool.chmod(0o755)

    def build(self, *args: str, fail: str = "") -> int:
        env = {**os.environ, "PATH": f"{self.root}:{os.environ['PATH']}", "FAIL": fail}
        return run(["sh", SCRIPT, *args], cwd=self.root, env=env, check=False).returncode

    def test_only_requested_dependencies_are_compiled_and_placeholders_are_invalidated(self) -> None:
        args = ["-p", "prism3d-host", "--example", "projects_host"]
        self.assertEqual(self.build(*args), 0)
        self.assertEqual((self.root / "build").read_text().splitlines(), ["build", "--release", "--locked", *args])
        cleaned = (self.root / "clean").read_text().splitlines()
        self.assertEqual(cleaned[:2], ["clean", "--release"])
        self.assertLessEqual({"prism3d-host", "test-support", "project-service", "slicer-service"}, set(cleaned[3::2]))
        self.assertFalse((self.root / "host/service/examples/projects_host.rs").exists())
        for path in CRATES:
            src = self.root / path / "src"
            self.assertFalse((src / "main.rs").exists())
            self.assertGreater((src / "lib.rs").stat().st_size, 0)

    def test_failed_build_does_not_produce_a_dependency_layer(self) -> None:
        self.assertEqual(self.build("-p", "project-service", fail="build"), 42)
        self.assertFalse((self.root / "clean").exists())

    def test_failed_cleanup_does_not_leave_a_successful_layer(self) -> None:
        self.assertEqual(self.build("-p", "prism3d", "-p", "filament-service", fail="clean"), 42)
