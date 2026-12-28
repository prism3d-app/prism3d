import subprocess
import tempfile
import unittest
from pathlib import Path
from typing import BinaryIO
from unittest.mock import patch

from tools.ci.orca_proof import architecture, collect, container_options
from tools.process import ToolError


class NativeOrcaProof(unittest.TestCase):
    def test_docker_and_host_must_have_the_same_supported_native_arch(self) -> None:
        architecture("x86_64", "amd64")
        architecture("arm64", "aarch64")
        for machine, daemon in [("aarch64", "amd64"), ("riscv64", "riscv64")]:
            with self.subTest(machine=machine, daemon=daemon), self.assertRaises(ToolError):
                architecture(machine, daemon)

    def test_a_proof_has_only_private_mounts_and_the_normal_container_controls(self) -> None:
        options = container_options()
        self.assertEqual(options[options.index("--network") + 1], "none")
        self.assertEqual(options[options.index("--cap-drop") + 1], "ALL")
        self.assertEqual(options[options.index("--security-opt") + 1], "no-new-privileges")
        self.assertEqual(options[options.index("--cgroupns") + 1], "private")
        self.assertEqual(
            options[options.index("--tmpfs") + 1],
            "/run/slicer:size=256m,uid=10001,gid=10001,mode=0700,noexec,nosuid,nodev",
        )
        self.assertIn("--read-only", options)
        for flag in ["--privileged", "--mount", "--volume", "--platform"]:
            self.assertNotIn(flag, options)

    def test_both_proof_profiles_are_required_and_file_names_are_exact(self) -> None:
        names = ["orca-proof-direct-10-123_0.profraw", "orca-proof-projects-11-456_0.profraw"]

        def profile(command: list[str], *, stdout: BinaryIO, check: bool) -> subprocess.CompletedProcess[bytes]:
            self.assertTrue(check)
            self.assertIn(command[-1], [f"/coverage/{name}" for name in names])
            stdout.write(b"profile")
            return subprocess.CompletedProcess(command, 0)

        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            with (
                patch("tools.ci.orca_proof.output", return_value="\n".join(names)),
                self.assertRaisesRegex(ToolError, "library proof produced no coverage"),
            ):
                collect("container", directory, library=True)
            for entries in [[], names[:1], [*names, "../outside.profraw"]]:
                with (
                    patch("tools.ci.orca_proof.output", return_value="\n".join(entries)),
                    self.assertRaises(ToolError),
                ):
                    collect("container", directory)
            with (
                patch("tools.ci.orca_proof.output", return_value="\n".join(names)),
                patch("tools.ci.orca_proof.subprocess.run", side_effect=profile),
            ):
                collect("container", directory)
            self.assertEqual({path.name for path in directory.iterdir()}, set(names))
