import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from typing import BinaryIO
from unittest.mock import patch

from tools.ci.orca_proof import DOCKERFILE, architecture, build_image, collect, container_options
from tools.ci.tests.site_workflow_test import REPOSITORY, selected
from tools.process import ToolError
from tools.workflows import load, step


class NativeOrcaProof(unittest.TestCase):
    def test_only_main_can_write_the_architecture_specific_runtime_cache(self) -> None:
        job = load(".github/workflows/measure-coverage.yml")["jobs"]["rust"]
        runtime = step(job, name="Load the pinned native Orca runtime")
        for item in (runtime, step(job, step_id="orca-builder")):
            self.assertTrue(selected(item["if"], {"matrix.cell": "slicer-orca"}))
            self.assertFalse(selected(item["if"], {"matrix.cell": "slicer-service"}))
        inputs = runtime["with"]
        self.assertEqual(inputs["target"], "orca-runtime")
        self.assertIs(inputs["load"], True)
        self.assertNotIn("push", inputs)
        self.assertEqual(inputs["tags"], "${{ env.PRISM3D_ORCA_RUNTIME }}")
        scope = "type=gha,scope=orca-runtime-${{ runner.arch }}"
        self.assertEqual(inputs["cache-from"], scope)
        guard, export = inputs["cache-to"].removeprefix("${{ ").split(" && format(")
        self.assertEqual(export, "'type=gha,scope=orca-runtime-{0},mode=min,compression=zstd', runner.arch) || '' }}")
        context = {"github.repository": REPOSITORY, "github.ref": "refs/heads/main", "github.event_name": "push"}
        self.assertTrue(selected(guard, context))
        self.assertTrue(selected(guard, context | {"github.event_name": "workflow_dispatch"}))
        for key, value in (
            ("github.repository", "other/repo"),
            ("github.ref", "refs/pull/1/merge"),
            ("github.event_name", "pull_request"),
        ):
            with self.subTest(key=key):
                self.assertFalse(selected(guard, context | {key: value}))

    def test_loaded_runtime_only_replaces_the_base_not_the_test_build(self) -> None:
        with patch.dict(os.environ, PRISM3D_ORCA_RUNTIME="proof:ci"), patch("tools.ci.orca_proof.run") as run:
            build_image("unique", Path("/build/launcher"), Path("fresh-tests"))
            self.assertEqual(run.call_args_list[0].args[0], ["docker", "image", "inspect", "proof:ci"])
            build = run.call_args.args[0]
            self.assertEqual(build[:4], ["docker", "build", "-f", DOCKERFILE])
            self.assertIn("LAUNCHER=/build/launcher", build)
            self.assertEqual(build[build.index("--build-context") + 1], "orca-runtime=docker-image://proof:ci")
            self.assertEqual(build[build.index("--network") + 1], "none")
            self.assertEqual(build[-3:], ["-t", "unique", Path("fresh-tests")])
            self.assertNotIn("--cache-to", build)

    def test_missing_runtime_does_not_fall_back_to_a_remote_tag(self) -> None:
        with patch.dict(os.environ, PRISM3D_ORCA_RUNTIME="missing:ci"), patch("tools.ci.orca_proof.run") as run:
            run.side_effect = ToolError("missing")
            with self.assertRaises(ToolError):
                build_image("unique", Path("launcher"), Path("tests"))
            run.assert_called_once_with(["docker", "image", "inspect", "missing:ci"], capture=True)

    def test_local_proof_still_builds_from_the_pinned_dockerfile(self) -> None:
        with patch.dict(os.environ, PRISM3D_ORCA_RUNTIME=""), patch("tools.ci.orca_proof.run") as run:
            build_image("unique", Path("launcher"), Path("tests"))
            run.assert_called_once_with(
                ["docker", "build", "-f", DOCKERFILE, "--build-arg", "LAUNCHER=launcher", "-t", "unique", Path("tests")]
            )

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
