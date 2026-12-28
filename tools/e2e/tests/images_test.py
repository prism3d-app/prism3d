"""Exercise the Actions Compose image handoff without starting a Docker daemon."""

import json
import os
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from tools.ci.changes import FULL
from tools.e2e import hosted, images, sandbox
from tools.process import ROOT, ToolError
from tools.workflows import load


def compose(name: str, project: str) -> str:
    targets = {}
    for service in sandbox.SUITES[name].prebuilt_services:
        targets[service] = {
            "context": str(ROOT),
            "dockerfile": str(ROOT / "Dockerfile"),
            "tags": [f"{project}-{service}"],
            "target": "prism3d-usb" if name == "printers" and service == "prism3d" else service,
        }
    return json.dumps({"target": targets})


class ImageHandoff(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = Path(self.enterContext(TemporaryDirectory()))
        self.output = self.temp / "outputs"
        self.destination = "prism3d-e2e-images-123-2-filament-postgres"
        self.enterContext(
            patch.dict(
                os.environ,
                {
                    "RUNNER_TEMP": str(self.temp),
                    "GITHUB_RUN_ID": "123",
                    "GITHUB_SHA": "a" * 40,
                    "GITHUB_OUTPUT": str(self.output),
                    "E2E_SUITES": json.dumps(FULL.sandboxes),
                    sandbox.COMPOSED_IMAGE_PROJECT: self.destination,
                },
            )
        )
        self.enterContext(patch.object(hosted, "bake", side_effect=compose))
        self.docker = self.enterContext(patch.object(images, "run"))
        for release in ("filament", "projects", "projects-standalone", "workshop"):
            directory = self.temp / "web" / release
            directory.mkdir(parents=True)
            (directory / "index.html").write_text(release)
        (self.temp / "web/projects/with-workflow.html").write_text("workflow")
        (self.temp / "web/projects-standalone/login.html").write_text("login")
        self.bin = self.temp / "binary/usr/local/bin"
        self.bin.mkdir(parents=True)
        for name in images.BINARIES.values():
            (self.bin / name).write_text(name)

    def test_both_engines_reuse_the_same_build_and_usb_is_not_collapsed(self) -> None:
        contexts = images.payloads("workshop", self.temp)
        full = images.build_plan("workshop", FULL.sandboxes, contexts)
        self.assertCountEqual(
            [target["target"] for target in full["target"].values()],
            ["prism3d", "prism3d-usb", "workshop-schema", "mocks"],
        )
        for target in full["target"].values():
            if target["target"] == "mocks":
                self.assertNotIn("contexts", target)
            else:
                self.assertEqual(
                    target["contexts"],
                    {
                        "web-payload": str(self.temp / "web"),
                        "workshop-payload": str(self.temp / "binary"),
                    },
                )
        self.assertEqual(images.groups(["projects-sqlite", "projects-postgres"]), ["identity", "projects"])
        plan = images.build_plan("projects", FULL.sandboxes, images.payloads("projects", self.temp))
        self.assertEqual(len(plan["target"]), 1)

    def test_no_silent_source_fallback_for_missing_payloads_or_overrides(self) -> None:
        for path in (
            self.bin / "project-service",
            self.temp / "web/projects/with-workflow.html",
            self.temp / "web/projects-standalone/login.html",
        ):
            path.write_bytes(b"")
            with self.assertRaisesRegex(ToolError, "invalid sandbox build input"):
                images.execute("plan", "projects")
            path.write_text("restored")
        for override in ({"args": {"VITE_PRISM3D_VERSION": "other"}}, {"contexts": {"web": "other"}}):
            with (
                patch.object(images, "targets", return_value={"projects": override}),
                self.assertRaisesRegex(ToolError, "Unsupported sandbox build overrides"),
            ):
                images.execute("plan", "projects")
        self.docker.assert_not_called()

    def test_only_immutable_ids_from_the_required_producers_are_selected(self) -> None:
        ids = {"projects": "3", "workshop": "4"}
        needs = {f"image-{g}": {"result": "success", "outputs": {"artifact": value}} for g, value in ids.items()}
        with patch.dict(os.environ, IMAGE_ARTIFACTS=json.dumps(needs)):
            images.execute("select", "composed-postgres")
        self.assertEqual(self.output.read_text().splitlines()[-1], "ids=3,4")
        needs["image-projects"]["result"] = "cancelled"
        with patch.dict(os.environ, IMAGE_ARTIFACTS=json.dumps(needs)), self.assertRaises(ToolError):
            images.execute("select", "composed-postgres")
        for invalid in ("", "0", "3", "1,2"):
            with self.assertRaises(ToolError):
                images.artifact_ids("composed-postgres", {**ids, "workshop": invalid})

    def test_assembly_rejects_missing_duplicate_or_multiple_artifact_ids(self) -> None:
        for invalid in ("", "0", "123", "1,2"):
            with patch.dict(os.environ, BINARY_ID="123", WEB_ID=invalid), self.assertRaises(ToolError):
                images.execute("inputs", "filament")
        with patch.dict(os.environ, BINARY_ID="123", WEB_ID="456"):
            images.execute("inputs", "filament")

    def test_each_suite_waits_for_exactly_its_images_and_each_image_uses_one_binary_and_web(self) -> None:
        jobs = load(".github/workflows/ci.yml")["jobs"]
        gate = set(jobs["gate"]["needs"])
        self.assertLessEqual(images.jobs(FULL.sandboxes).keys(), gate)
        for family, cells in images.families(FULL.sandboxes).items():
            consumers = jobs[f"e2e-{family}"]["needs"]
            for cell in cells:
                self.assertCountEqual(consumers, ["changes", *(f"image-{group}" for group in images.groups([cell]))])
        for group in images.groups(FULL.sandboxes):
            producer = jobs[f"image-{group}"]
            self.assertCountEqual(producer["needs"], ["changes", "build-web", f"build-{group}"])
            self.assertEqual(producer["with"]["group"], group)
            self.assertEqual(jobs[f"build-{group}"]["with"]["component"], group)

    def test_selective_runs_never_expand_the_suite_or_require_unrelated_builds(self) -> None:
        for cells, required in (
            ([], set()),
            (
                ["filament-sqlite", "filament-postgres"],
                {"build-web", "build-filament", "image-filament", "e2e-filament"},
            ),
            (["printers-sqlite"], {"build-web", "build-workshop", "image-workshop", "e2e-printers"}),
            (
                ["screenshots"],
                {"build-web", "build-workshop", "build-projects", "image-workshop", "image-projects", "e2e-composed"},
            ),
        ):
            self.assertCountEqual([cell for group in images.families(cells).values() for cell in group], cells)
            self.assertEqual({name for name, active in images.jobs(cells).items() if active}, required)

    def test_restore_requires_a_regular_archive_and_the_exact_candidate_tag(self) -> None:
        directory = self.temp / "images"
        directory.mkdir()
        archive = directory / "filament.tar"
        archive.symlink_to("other")
        with self.assertRaises(ToolError):
            images.restore("filament-postgres", directory)
        self.docker.assert_not_called()
        archive.unlink()
        images.execute("plan", "filament")
        images.execute("save", "filament")
        tag = self.docker.call_args.args[0][-1]
        archive.touch()
        with patch.dict(os.environ, GITHUB_RUN_ATTEMPT="2"):
            images.restore("filament-postgres", directory)
        self.assertEqual(self.docker.call_args.args[0], ["docker", "tag", "--", tag, f"{self.destination}-filament"])
        self.assertFalse(archive.exists())
