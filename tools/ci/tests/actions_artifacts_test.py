import hashlib
import json
import os
import stat
import unittest
from io import BytesIO
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch
from zipfile import ZipFile, ZipInfo

from tools.ci import REPOSITORY
from tools.ci import actions_artifacts as artifacts
from tools.ci.coverage import actions as coverage
from tools.ci.coverage import codecov
from tools.ci.visual_review import github
from tools.process import ToolError
from tools.workflows import load

HEAD, MERGE = "a" * 40, "b" * 40
FORK = "fork/prism3d"
PR = github.MergeHead(17, HEAD, MERGE)
RUN = {
    "id": 1001,
    "run_attempt": 1,
    "path": artifacts.CI_WORKFLOW,
    "event": "pull_request",
    "repository": {"full_name": REPOSITORY},
    "head_repository": {"full_name": FORK},
    "head_sha": HEAD,
    "head_branch": "change",
    "status": "completed",
    "conclusion": "success",
}
PULL = {
    "state": "open",
    "mergeable": True,
    "merge_commit_sha": MERGE,
    "base": {"ref": "main"},
    "head": {"ref": "change", "sha": HEAD, "repo": {"full_name": FORK}},
}


class ArtifactIdentity(unittest.TestCase):
    def test_fork_workflow_must_match_source_and_not_be_superseded(self) -> None:
        other_fork = RUN | {"head_repository": {"full_name": "other/prism3d"}, "id": 1002}
        with (
            patch.object(github, "request", return_value=PULL),
            patch.object(artifacts, "runs", return_value=[other_fork, RUN]) as runs,
            patch.object(artifacts, "find", return_value={"id": 1}) as find,
        ):
            self.assertTrue(artifacts.current(PR, 1001, 1, success=True))
            find.assert_called_once_with(1001, f"tested-merge-{MERGE}")
            self.assertFalse(artifacts.current(PR, 1001, 2))
            runs.return_value = [RUN | {"id": 1003, "status": "in_progress"}, RUN]
            self.assertFalse(artifacts.current(PR, 1001, 1))
            runs.return_value = [RUN | {"conclusion": "failure"}]
            self.assertTrue(artifacts.current(PR, 1001, 1))
            self.assertFalse(artifacts.current(PR, 1001, 1, success=True))
            find.return_value = None
            self.assertFalse(artifacts.current(PR, 1001, 1))

    def test_push_and_wrong_workflow_do_not_start_pr_publication(self) -> None:
        for event in (RUN | {"event": "push"}, RUN | {"path": artifacts.MAIN_WORKFLOW}):
            self.assertIsNone(artifacts.requested("workflow_run", {"workflow_run": event}))

    def test_only_the_visual_reader_can_opt_into_an_active_attempt(self) -> None:
        active = RUN | {"status": "in_progress", "conclusion": None}
        self.assertIsNone(artifacts.requested("workflow_run", {"workflow_run": active}))
        with (
            patch.object(github, "request", return_value=PULL),
            patch.object(artifacts, "runs", return_value=[active]),
            patch.object(artifacts, "find", return_value={"id": 1}),
        ):
            self.assertFalse(artifacts.current(PR, 1001, 1))
            self.assertFalse(artifacts.current(PR, 1001, 1, success=True, allow_running=True))
            self.assertTrue(artifacts.current(PR, 1001, 1, allow_running=True))
            self.assertFalse(artifacts.current(PR, 1001, 2, allow_running=True))

    def test_only_exact_main_workflow_runs_can_supply_the_baseline(self) -> None:
        main = RUN | {
            "path": artifacts.MAIN_WORKFLOW,
            "event": "push",
            "head_branch": "main",
            "head_repository": {"full_name": REPOSITORY},
        }
        candidates = [
            main | {"path": artifacts.CI_WORKFLOW},
            main | {"event": "pull_request"},
            main | {"head_sha": MERGE},
            main | {"repository": {"full_name": FORK}},
            main | {"head_repository": {"full_name": FORK}},
            main | {"head_branch": "other"},
            main,
        ]
        response = {"total_count": len(candidates), "workflow_runs": candidates}
        with patch.object(github, "request", side_effect=[response, {"total_count": 0, "workflow_runs": []}]):
            self.assertEqual(coverage.main_runs(HEAD), [main])

    def test_missing_baseline_has_a_deadline_and_read_errors_are_not_retried(self) -> None:
        with (
            patch.object(coverage, "main_runs", return_value=[]) as runs,
            patch.object(coverage, "sleep") as delay,
            self.assertRaises(ToolError),
        ):
            coverage.main_artifact(HEAD)
        self.assertEqual((runs.call_count, delay.call_count), (7, 6))
        with (
            patch.object(github, "request", side_effect=ToolError("access denied")) as read,
            self.assertRaises(ToolError),
        ):
            coverage.main_artifact(HEAD)
        read.assert_called_once()

    def test_base_lookup_waits_for_the_exact_push_artifact_not_codecov_or_another_branch(self) -> None:
        other = RUN | {"head_branch": "feature"}
        main = RUN | {
            "id": 1010,
            "head_branch": "main",
            "head_repository": {"full_name": REPOSITORY},
            "status": "in_progress",
        }
        report = {"id": 14}
        with (
            patch.object(artifacts, "runs", return_value=[other, main]) as runs,
            patch.object(artifacts, "find", side_effect=[None, report]) as find,
            patch.object(coverage, "sleep") as wait,
        ):
            self.assertEqual(coverage.main_artifact(HEAD), report)
            runs.assert_called_with(artifacts.MAIN_WORKFLOW, "push", HEAD, branch="main")
            find.assert_called_with(1010, f"main-coverage-{HEAD}")
            self.assertEqual(find.call_count, 2)
            wait.assert_called_once()
        with (
            patch.object(artifacts, "runs", side_effect=[[main | {"status": "completed"}], []]),
            patch.object(artifacts, "find", return_value=None),
            self.assertRaisesRegex(ToolError, f"Missing exact Main coverage for {HEAD}"),
        ):
            coverage.main_artifact(HEAD)

        with (
            patch.object(artifacts, "runs", side_effect=[[main | {"status": "completed"}], [main | {"id": 1011}]]),
            patch.object(artifacts, "find", return_value=report) as find,
        ):
            self.assertEqual(coverage.main_artifact(HEAD), report)
            find.assert_called_once_with(1011, f"main-coverage-{HEAD}")


class DirectUpload(unittest.TestCase):
    def setUp(self) -> None:
        self.root = Path(self.enterContext(TemporaryDirectory()))
        self.event = self.root / "event.json"
        self.output = self.root / "output"
        self.pull = {
            "number": 17,
            "head": {"sha": HEAD, "repo": {"full_name": REPOSITORY}},
            "base": {"ref": "main", "repo": {"full_name": REPOSITORY}},
        }
        self.event.write_text(json.dumps({"pull_request": self.pull}))
        self.enterContext(
            patch.dict(
                os.environ,
                GITHUB_EVENT_NAME="pull_request",
                GITHUB_EVENT_PATH=str(self.event),
                GITHUB_OUTPUT=str(self.output),
                GITHUB_REPOSITORY=REPOSITORY,
                GITHUB_ACTOR="writer",
                GITHUB_REF="refs/pull/17/merge",
                GITHUB_SHA=MERGE,
                GITHUB_RUN_ID="1001",
                GITHUB_RUN_ATTEMPT="1",
                RUNNER_TEMP=str(self.root),
                COVERAGE_OWNERS='["settings-web"]',
            )
        )
        self.enterContext(patch.object(github, "current_merge", return_value=PR))
        self.latest = self.enterContext(patch.object(artifacts, "latest", return_value=RUN | {"status": "in_progress"}))

    def test_only_the_upload_job_can_request_oidc_and_it_runs_after_coverage(self) -> None:
        jobs = load(artifacts.CI_WORKFLOW)["jobs"]
        self.assertEqual(
            [name for name, job in jobs.items() if job.get("permissions", {}).get("id-token") == "write"],
            ["codecov"],
        )
        self.assertEqual(jobs["codecov"]["needs"], ["changes", "coverage"])
        self.assertNotIn("codecov", jobs["gate"]["needs"])
        self.assertEqual(
            jobs["codecov"]["steps"][0]["with"],
            {"ref": "${{ github.event.pull_request.base.sha }}", "persist-credentials": False},
        )

    def test_forks_dependabot_and_non_merge_refs_cannot_upload_directly(self) -> None:
        for changes in ({"GITHUB_ACTOR": "dependabot[bot]"}, {"GITHUB_REF": "refs/heads/main"}):
            with patch.dict(os.environ, changes), self.assertRaises(ToolError):
                coverage.publish("direct")
        self.event.write_text(json.dumps({"pull_request": self.pull | {"head": PULL["head"]}}))
        with self.assertRaises(ToolError):
            coverage.publish("direct")
        self.latest.assert_not_called()

    def test_only_a_current_attempt_can_prepare_or_notify(self) -> None:
        target = {"merge": MERGE, "head": HEAD, "number": "17", "commit": HEAD}
        with (
            patch.object(artifacts, "find", return_value={"id": 8}) as find,
            patch.object(coverage, "unpack") as unpack,
            patch.object(coverage, "tested_base", return_value="c" * 40),
            patch.object(codecov, "wait_for_baseline") as wait,
            patch.object(coverage, "publication_target", return_value=json.dumps(target)),
        ):
            coverage.publish("direct")
            find.assert_called_once_with(1001, f"pr-coverage-{MERGE}")
            self.assertEqual([owner.flag for owner in unpack.call_args.args[2]], ["settings-web"])
            wait.assert_called_once()
            self.assertEqual(
                dict(line.split("=", 1) for line in self.output.read_text().splitlines())["target"], json.dumps(target)
            )
            self.output.unlink()
            with patch.dict(os.environ, PR_TARGET=json.dumps(target)):
                coverage.publish("notify")
                self.assertEqual(self.output.read_text(), f"commit={HEAD}\n")
                self.output.unlink()
                self.latest.return_value = RUN | {"status": "in_progress", "run_attempt": 2}
                coverage.publish("notify")
                coverage.publish("direct")
                self.assertFalse(self.output.exists())
                unpack.assert_called_once()


class ArtifactBytes(unittest.TestCase):
    def setUp(self) -> None:
        self.root = Path(self.enterContext(TemporaryDirectory()))
        self.archive = self.root / "artifact.zip"

    def test_checks_the_download_digest_and_does_not_forward_the_token_on_redirect(self) -> None:
        content = b"verified"
        doc = {"id": 123, "size_in_bytes": len(content), "digest": f"sha256:{hashlib.sha256(content).hexdigest()}"}
        with (
            patch.dict(os.environ, GITHUB_TOKEN="fixture"),
            patch.object(artifacts, "urlopen", side_effect=[BytesIO(content), BytesIO(b"tampered")]) as fetch,
        ):
            artifacts.download(doc, self.archive, 32)
            self.assertEqual(self.archive.read_bytes(), content)
            request = fetch.call_args.args[0]
            self.assertEqual(request.unredirected_hdrs["Authorization"], "Bearer fixture")
            self.assertNotIn("Authorization", request.headers)
            with self.assertRaisesRegex(ToolError, "published digest"):
                artifacts.download(doc, self.root / "tampered.zip", 32)

    def test_only_exact_regular_files_can_be_consumed(self) -> None:
        expected = {"one.lcov"}
        with ZipFile(self.archive, "w") as bundle:
            bundle.writestr("one.lcov", b"coverage")
        self.assertEqual(artifacts.members(self.archive, expected, 32), {"one.lcov": b"coverage"})
        with self.assertRaisesRegex(ValueError, "expanded size"):
            artifacts.members(self.archive, expected, 3)
        with ZipFile(self.archive, "a") as bundle:
            bundle.writestr("../one.lcov", b"elsewhere")
        with self.assertRaisesRegex(ValueError, "Unexpected or missing"):
            artifacts.members(self.archive, expected, 32)
        link = ZipInfo("one.lcov")
        link.create_system = 3
        link.external_attr = (stat.S_IFLNK | 0o777) << 16
        with ZipFile(self.archive, "w") as bundle:
            bundle.writestr(link, b"elsewhere")
        with self.assertRaisesRegex(ValueError, "Invalid Actions artifact entry"):
            artifacts.members(self.archive, expected, 32)
