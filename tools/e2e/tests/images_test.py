"""Exercise the Actions Compose image handoff without starting a Docker daemon."""

import json
import os
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from tools.ci.changes import FULL
from tools.e2e import hosted, images, sandbox
from tools.process import ROOT, ToolError, run
from tools.workflows import load, step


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

    def test_both_engines_reuse_the_same_build_and_usb_is_not_collapsed(self) -> None:
        full = images.build_plan("workshop", FULL.sandboxes)
        self.assertCountEqual(
            [target["target"] for target in full["target"].values()],
            ["prism3d", "prism3d-usb", "workshop-schema", "mocks"],
        )
        self.assertEqual(images.groups(["projects-sqlite", "projects-postgres"]), ["identity", "projects"])
        self.assertEqual(len(images.build_plan("projects", FULL.sandboxes)["target"]), 1)

    def test_only_immutable_ids_from_the_required_producers_are_selected(self) -> None:
        record = step(load(".github/workflows/repository.yml")["jobs"]["images"], step_id="record")
        groups = images.groups(FULL.sandboxes)
        for i, group in enumerate(groups, 1):
            run(["bash", "-e", "-c", record["run"]], env={**os.environ, "GROUP": group, "ARTIFACT_ID": str(i)})
        ids = dict(line.split("=") for line in self.output.read_text().splitlines())
        with patch.dict(os.environ, IMAGE_ARTIFACTS=json.dumps(ids)):
            images.execute("select", "composed-postgres")
        self.assertEqual(self.output.read_text().splitlines()[-1], "ids=3,4")
        for invalid in ("", "0", "3", "1,2"):
            with self.assertRaises(ToolError):
                images.artifact_ids("composed-postgres", {**ids, "workshop": invalid})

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
