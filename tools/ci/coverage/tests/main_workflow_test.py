import json
import os
import unittest
from pathlib import Path
from shutil import copytree
from tempfile import TemporaryDirectory
from typing import Any

from tools.ci.coverage.owners import read_owners
from tools.ci.tests.site_workflow_test import REPOSITORY, selected
from tools.process import run
from tools.workflows import load, step

SHA = "a" * 40
RUN = "123"


class MainCoverageWorkflow(unittest.TestCase):
    def setUp(self) -> None:
        jobs: dict[str, Any] = load(".github/workflows/main-coverage.yml")["jobs"]
        self.publisher = jobs["coverage"]
        self.measurement = jobs[self.publisher["needs"]]
        assembly = load(self.measurement["uses"])["jobs"]["assemble"]
        self.keep = assembly["steps"][-1]["with"]
        self.fetch = step(self.publisher, name="Fetch validated Main coverage")["with"]
        self.publish = step(self.publisher, name="Publish coverage")
        action = load(self.publish["uses"] + "/action.yml")
        self.validate = step(action["runs"], step_id="reports")
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)

    def test_main_publication_waits_for_read_only_owner_measurement(self) -> None:
        workflow = load(".github/workflows/main-coverage.yml")
        self.assertEqual(workflow["on"], {"push": {"branches": ["main"]}, "workflow_dispatch": None})
        jobs = workflow["jobs"]
        self.assertEqual(workflow["permissions"], {"contents": "read"})
        writers = {job for job, spec in jobs.items() if spec.get("permissions", {}).get("id-token") == "write"}
        self.assertEqual(writers, {"coverage"})
        self.assertEqual(set(jobs), {"snapshot", "select", "measured", "coverage", "ready"})
        self.assertNotIn("environment", self.publisher)
        self.assertEqual(self.measurement["needs"], "select")
        self.assertNotIn("secrets", self.measurement)
        self.assertEqual(self.measurement["with"]["owners"], "all")
        self.assertEqual(self.keep["if-no-files-found"], "error")
        self.assertEqual(self.keep["retention-days"], 30)
        self.assertNotIn("if", self.measurement)
        self.assertNotIn("if", self.publisher)
        ready = jobs["ready"]
        self.assertEqual(ready["needs"], "coverage")
        self.assertFalse(any(s.get("uses") == self.publish["uses"] for s in ready["steps"]))

    def test_only_the_independent_main_snapshot_can_save_dependencies(self) -> None:
        snapshot = load(".github/workflows/main-coverage.yml")["jobs"]["snapshot"]
        rust = load(self.measurement["uses"])["jobs"]["rust"]
        self.assertNotIn("needs", snapshot)
        for name in ("CARGO_PROFILE_TEST_DEBUG", "CARGO_INCREMENTAL"):
            self.assertEqual(snapshot["env"][name], rust["env"][name])
        lookup = step(snapshot, step_id="deps")
        action = load(lookup["uses"] + "/action.yml")
        (restore,) = [s for s in rust["steps"] if s.get("uses") == lookup["uses"]]
        self.assertNotIn("snapshot", restore.get("with", {}))
        cache = step(action["runs"], step_id="deps")["with"]
        guard = cache["save-if"].removeprefix("${{ ").removesuffix(" }}")
        context = {
            "inputs.snapshot": lookup["with"]["snapshot"],
            "github.event_name": "push",
            "github.repository": REPOSITORY,
            "github.ref": "refs/heads/main",
        }
        self.assertTrue(selected(guard, context))
        self.assertTrue(selected(guard, context | {"github.event_name": "workflow_dispatch"}))
        for key, value in (
            ("inputs.snapshot", action["inputs"]["snapshot"]["default"]),
            ("github.event_name", "pull_request"),
            ("github.ref", "refs/pull/17/merge"),
            ("github.repository", "other/prism3d"),
        ):
            with self.subTest(key=key, value=value):
                self.assertFalse(selected(guard, context | {key: value}))

    def test_rust_setup_deadlines_do_not_limit_compilation_or_tests(self) -> None:
        rust = load(self.measurement["uses"])["jobs"]["rust"]
        snapshot = load(".github/workflows/main-coverage.yml")["jobs"]["snapshot"]
        for job, cache, native in (
            (rust, "Restore instrumented Rust dependencies", "Install native packages"),
            (snapshot, "Look up the Rust dependency snapshot", "Install native build packages"),
        ):
            for name in ("Install Rust and coverage tools", cache, native):
                with self.subTest(name=name):
                    setup = step(job, name=name)
                    self.assertEqual(setup["timeout-minutes"], 5)
                    self.assertNotIn("continue-on-error", setup)
        self.assertNotIn("timeout-minutes", step(snapshot, name="Build the dependency snapshot on a miss"))
        self.assertEqual(rust["timeout-minutes"], 60)

    def keep_reports(self) -> Path:
        runner = self.root / "collector"
        reports = Path(self.keep["path"].replace("${{ runner.temp }}", str(runner)))
        reports.mkdir(parents=True)
        for owner in read_owners().values():
            suffix = "rs" if owner.language == "rust" else "ts"
            (reports / f"{owner.flag}.lcov").write_text(
                f"SF:{owner.roots[0]}fixture.{suffix}\nDA:1,1\nend_of_record\n", encoding="utf-8"
            )
        name = str(self.measurement["with"]["artifact"]).replace("${{ github.sha }}", SHA)
        path = self.root / RUN / name
        copytree(reports, path)
        return path

    def validate_attempt(self, run_id: str, sha: str, attempt: int) -> tuple[int, list[str]]:
        # Stand in for the Actions artifact service. Without a token the download action
        # only sees artifacts in this run, irrespective of the attempt that created them.
        self.assertNotIn("github-token", self.fetch)
        temp = self.root / f"runner-{attempt}"
        output = temp / "outputs"
        temp.mkdir()
        path = self.fetch["path"].replace("${{ runner.temp }}", str(temp))
        artifact = self.root / run_id / str(self.fetch["name"]).replace("${{ github.sha }}", sha)
        if artifact.is_dir():
            copytree(artifact, path)
        reports_dir = self.publish["with"]["reports-dir"].replace("${{ runner.temp }}", str(temp))
        result = run(
            ["bash", "-e", "-c", self.validate["run"]],
            env={
                **os.environ,
                "HEAD_SHA": sha,
                "GITHUB_SHA": sha,
                "GITHUB_RUN_ID": run_id,
                "GITHUB_RUN_ATTEMPT": str(attempt),
                "GITHUB_EVENT_NAME": "push",
                "COVERAGE_OWNERS": self.publish["with"]["owners"],
                "REPORTS_DIR": reports_dir,
                "GITHUB_OUTPUT": str(output),
            },
            capture=True,
            check=False,
        )
        owners = json.loads(output.read_text().partition("=")[2]) if output.exists() else []
        return result.returncode, owners

    def test_a_publication_retry_can_validate_reports_from_successful_measurement(self) -> None:
        self.keep_reports()
        self.assertEqual(self.publisher["needs"], "measured")
        self.assertEqual(self.validate_attempt(RUN, SHA, 2), (0, list(read_owners())))

    def test_retry_cannot_use_another_runs_artifact_or_a_different_shas_artifact(self) -> None:
        self.keep_reports()
        self.assertEqual(self.validate_attempt("124", SHA, 2), (1, []))
        self.assertEqual(self.validate_attempt(RUN, "b" * 40, 3), (1, []))

    def test_a_missing_owner_in_the_retained_artifact_stops_publication(self) -> None:
        artifact = self.keep_reports()
        (artifact / "host-web.lcov").unlink()
        self.assertEqual(self.validate_attempt(RUN, SHA, 2), (1, []))
