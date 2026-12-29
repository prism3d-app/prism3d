import json
import os
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch
from zipfile import ZipFile

from tools.ci import REPOSITORY, actions_artifacts
from tools.ci.coverage import actions, codecov, pr_publish
from tools.ci.tests.actions_artifacts_test import HEAD, MERGE, PR, PULL, RUN
from tools.ci.tests.site_workflow_test import selected
from tools.ci.visual_review import github
from tools.ci.visual_review.github import MergeHead
from tools.process import ToolError, output
from tools.workflows import load, step

BASE = "c" * 40
TREE = "e" * 40
RECEIPT = {"id": 1001, "attempt": 1}
TARGET = {"head": HEAD, "number": 17, "merge": MERGE, "base": BASE, "actions": RECEIPT}
REPORT = b"TN:\nSF:apps/printers/web/src/new.ts\nDA:1,1\nLF:1\nLH:1\nend_of_record\n"


class Publication(unittest.TestCase):
    def setUp(self) -> None:
        self.root = Path(self.enterContext(TemporaryDirectory()))
        self.event = self.root / "event.json"
        self.event.write_text(json.dumps({"workflow_run": RUN}))
        self.output = self.root / "output"
        self.enterContext(
            patch.dict(
                os.environ,
                GITHUB_REPOSITORY=REPOSITORY,
                GITHUB_REF="refs/heads/main",
                GITHUB_EVENT_NAME="workflow_run",
                GITHUB_EVENT_PATH=str(self.event),
                GITHUB_OUTPUT=str(self.output),
                RUNNER_TEMP=str(self.root),
            )
        )
        self.pull: github.Document = PULL | {"number": 17}
        self.commit: github.Document = {"sha": MERGE, "parents": [{"sha": BASE}, {"sha": HEAD}]}
        self.comparison: github.Document = {"merge_base_commit": {"sha": BASE}}
        self.runs: list[github.Document] = [RUN]
        self.jobs = [{"name": "coverage", "conclusion": "success"}]
        self.artifacts = [
            {"name": f"tested-merge-{MERGE}", "expired": False},
            {"name": f"pr-coverage-{MERGE}", "expired": False, "id": 99},
        ]
        self.archive = {"printers-web.lcov": REPORT}
        self.baseline = self.enterContext(patch.object(codecov, "wait_for_baseline"))
        self.enterContext(patch.object(github, "send", self.read))
        self.download = self.enterContext(patch.object(actions_artifacts, "download", side_effect=self.write_zip))

    def read(self, path: str) -> github.Document | list[github.Document]:
        responses: dict[str, github.Document | list[github.Document]] = {
            "pulls/17": self.pull,
            f"commits/{HEAD}/pulls?per_page=100": [self.pull],
            f"actions/workflows/ci.yml/runs?event=pull_request&head_sha={HEAD}&per_page=100": {
                "workflow_runs": self.runs,
                "total_count": len(self.runs),
            },
            "actions/runs/1001/jobs?per_page=100": {"jobs": self.jobs},
            f"actions/runs/1001/artifacts?name=tested-merge-{MERGE}&per_page=100": {"artifacts": self.artifacts},
            f"actions/runs/1001/artifacts?name=pr-coverage-{MERGE}&per_page=100": {"artifacts": self.artifacts},
            f"git/commits/{MERGE}": self.commit,
            f"compare/{BASE}...{HEAD}?per_page=1&page=2": self.comparison,
        }
        return responses[path]

    def write_zip(self, artifact: github.Document, destination: Path, _limit: int) -> None:
        self.assertEqual(artifact["id"], 99)
        with ZipFile(destination, "w") as archive:
            for name, data in self.archive.items():
                archive.writestr(name, data)

    def execute(self, command: str, target: str = "") -> dict[str, str]:
        self.output.unlink(missing_ok=True)
        with patch.dict(os.environ, PR_TARGET=target), patch.object(sys, "argv", ["coverage.actions", command]):
            actions.main()
        return dict(line.split("=", 1) for line in self.output.read_text().splitlines()) if self.output.exists() else {}

    def test_only_verified_reports_for_the_tested_merge_reach_the_publisher(self) -> None:
        outputs = self.execute("collect")
        self.assertEqual(json.loads(outputs.pop("target")), TARGET)
        self.assertEqual(outputs, {"number": "17", "owners": '["printers-web"]'})
        (lcov,) = (self.root / "pr-coverage").iterdir()
        self.assertEqual((lcov.name, lcov.read_bytes()), ("printers-web.lcov", REPORT))
        self.assertEqual(self.baseline.call_args.args[1:3], (BASE, REPOSITORY))
        self.assertIn("printers-web", self.baseline.call_args.args[3])
        self.assertIn("host-web", self.baseline.call_args.args[3])

    def test_a_lightweight_run_with_no_selected_coverage_skips_publication(self) -> None:
        self.jobs[0]["conclusion"] = "skipped"
        self.assertEqual(self.execute("collect"), {})
        self.download.assert_not_called()
        self.baseline.assert_not_called()

    def test_manual_dispatch_can_republish_the_current_completed_run(self) -> None:
        self.jobs.append({"name": "Upload to Codecov", "conclusion": "success"})
        self.assertEqual(self.execute("collect"), {})
        self.download.assert_not_called()
        self.event.write_text(json.dumps({"inputs": {"pr_number": "17"}}))
        with patch.dict(os.environ, GITHUB_EVENT_NAME="workflow_dispatch"):
            self.assertEqual(json.loads(self.execute("collect")["target"]), TARGET)

    def test_missing_duplicate_or_failed_coverage_jobs_are_not_valid_evidence(self) -> None:
        for jobs in ([], self.jobs * 2, [{"name": "coverage", "conclusion": "failure"}]):
            with self.subTest(jobs=jobs), self.assertRaises(ToolError):
                self.jobs = jobs
                self.execute("collect")
        self.download.assert_not_called()
        self.assertFalse(self.output.exists())

    def test_failed_cancelled_or_superseded_runs_cannot_publish(self) -> None:
        for change in (
            {"conclusion": "failure"},
            {"conclusion": "cancelled"},
            {"id": 1002, "status": "in_progress"},
            {"id": 1002},
            {"run_attempt": 2},
        ):
            with self.subTest(change=change):
                self.runs = [RUN | change]
                self.assertEqual(self.execute("collect"), {})
        self.download.assert_not_called()

    def test_a_newer_run_for_another_fork_on_the_same_head_does_not_hide_this_run(self) -> None:
        self.runs.append(RUN | {"id": 1002, "head_repository": {"full_name": "other/prism3d"}})
        collected = self.execute("collect")["target"]
        self.assertEqual(json.loads(collected), TARGET)
        with patch.object(pr_publish, "index_merge", return_value=(TREE, TREE)):
            prepared = self.execute("prepare", collected)["target"]
        self.assertEqual(self.execute("notify", prepared), {"commit": HEAD})

    def test_success_event_for_an_old_head_or_old_merge_cannot_publish(self) -> None:
        with patch.dict(self.pull, head=self.pull["head"] | {"sha": "0" * 40}):
            self.assertEqual(self.execute("collect"), {})
        self.artifacts[0]["name"] = f"tested-merge-{'0' * 40}"
        self.assertEqual(self.execute("collect"), {})
        self.download.assert_not_called()

    def test_success_event_waits_briefly_for_unknown_mergeability(self) -> None:
        self.pull["mergeable"] = None

        def ready(_: int) -> None:
            self.pull["mergeable"] = True

        with patch.object(github, "sleep", side_effect=ready) as delay:
            self.assertEqual(json.loads(self.execute("collect")["target"]), TARGET)
        delay.assert_called_once_with(2)

    def test_unsettled_mergeability_blocks_publication_after_bounded_retries(self) -> None:
        self.pull["mergeable"] = None
        with patch.object(github, "sleep") as delay, self.assertRaises(ToolError):
            self.execute("collect")
        self.assertEqual(delay.call_count, 3)
        self.download.assert_not_called()
        self.assertFalse(self.output.exists())

    def test_report_inputs_reject_a_wrong_parent_or_forged_owner_file(self) -> None:
        with patch.dict(self.commit, parents=[{"sha": HEAD}, {"sha": BASE}]), self.assertRaises(ToolError):
            self.execute("collect")
        self.download.assert_not_called()
        self.archive = {"../printers-web.lcov": REPORT}
        with self.assertRaises(ToolError):
            self.execute("collect")
        self.assertFalse((self.root / "printers-web.lcov").exists())
        self.assertFalse(self.output.exists())

    def test_a_missing_or_empty_report_cannot_trigger_publication(self) -> None:
        self.artifacts[1]["expired"] = True
        self.assertEqual(self.execute("collect"), {})
        self.artifacts[1]["expired"] = False
        self.archive.clear()
        with self.assertRaises(ToolError):
            self.execute("collect")
        self.assertFalse(self.output.exists())
        self.baseline.assert_not_called()

    def test_bad_lcov_is_not_logged_or_published(self) -> None:
        self.archive["printers-web.lcov"] = b"untrusted input"
        with self.assertRaises(ToolError) as failure:
            self.execute("collect")
        self.assertNotIn("untrusted input", str(failure.exception))  # allow-text-assert: keep PR data out of logs
        self.assertFalse(self.output.exists())
        self.baseline.assert_not_called()

    def test_a_partial_report_cannot_publish_without_the_exact_base(self) -> None:
        self.baseline.side_effect = ToolError("no baseline for the exact first parent")
        with self.assertRaises(ToolError) as failure:
            self.execute("collect")
        self.assertIs(failure.exception, self.baseline.side_effect)
        self.assertFalse(self.output.exists())

    def test_no_upload_or_notification_if_the_open_pr_changed(self) -> None:
        with patch.object(pr_publish, "index_merge", return_value=(TREE, TREE)) as index:
            self.pull["merge_commit_sha"] = "0" * 40
            self.assertEqual(self.execute("prepare", json.dumps(TARGET)), {})
            index.assert_not_called()
            self.pull["merge_commit_sha"] = MERGE
            upload_target = self.execute("prepare", json.dumps(TARGET))["target"]
            index.assert_called_once_with(PR, self.root / "pr-coverage-tree", os.environ)
        self.assertEqual(
            json.loads(upload_target),
            {
                "commit": HEAD,
                "merge": MERGE,
                "base": BASE,
                "head": HEAD,
                "number": "17",
                "branch": "pr17:main",
                "network": str(self.root / "pr-coverage-tree"),
                "actions": RECEIPT,
            },
        )
        self.assertEqual(self.execute("notify", upload_target), {"commit": HEAD})
        self.pull["merge_commit_sha"] = "0" * 40
        self.assertEqual(self.execute("notify", upload_target), {})
        self.pull["merge_commit_sha"] = MERGE
        self.pull["state"] = "closed"
        self.assertEqual(self.execute("notify", upload_target), {})

    def test_new_attempt_for_the_same_merge_blocks_upload_and_notification(self) -> None:
        with patch.object(pr_publish, "index_merge", return_value=(TREE, TREE)) as index:
            upload_target = self.execute("prepare", json.dumps(TARGET))["target"]
            self.runs = [RUN | {"run_attempt": 2}]
            self.assertEqual(self.execute("prepare", json.dumps(TARGET)), {})
            index.assert_called_once()
        self.assertEqual(self.execute("notify", upload_target), {})

    def test_different_trees_or_merge_bases_can_only_publish_a_merge_report(self) -> None:
        for tree, merge_base in (("f" * 40, BASE), (TREE, "0" * 40)):
            with self.subTest(tree=tree, merge_base=merge_base):
                self.comparison["merge_base_commit"] = {"sha": merge_base}
                with patch.object(pr_publish, "index_merge", return_value=(TREE, tree)):
                    upload_target = self.execute("prepare", json.dumps(TARGET))["target"]
                target = json.loads(upload_target)
                self.assertEqual((target["commit"], target["head"], target["base"]), (MERGE, HEAD, BASE))
                self.assertEqual(self.execute("notify", upload_target), {"commit": MERGE})

    def test_notification_rejects_a_commit_outside_the_verified_pair(self) -> None:
        with self.assertRaises(ToolError):
            self.execute("notify", json.dumps(TARGET | {"commit": BASE}))
        self.assertFalse(self.output.exists())

    def test_untrusted_workflow_cannot_collect_or_prepare(self) -> None:
        with patch.object(actions, "collect") as collect:
            for change in (
                {"GITHUB_REF": "refs/pull/17/merge"},
                {"GITHUB_REPOSITORY": "fork/prism3d"},
                {"GITHUB_EVENT_NAME": "pull_request"},
            ):
                for command in ("collect", "prepare", "notify"):
                    with patch.dict(os.environ, change), self.assertRaises(ToolError):
                        self.execute(command)
            collect.assert_not_called()
        self.download.assert_not_called()


class TreeIndex(unittest.TestCase):
    def test_git_never_receives_the_publisher_or_oidc_credentials(self) -> None:
        env = {
            "GITHUB_TOKEN": "writer",
            "ACTIONS_ID_TOKEN_REQUEST_URL": "https://runner",
            "ACTIONS_ID_TOKEN_REQUEST_TOKEN": "identity",
            "PATH": "/bin",
        }
        with (
            TemporaryDirectory() as root,
            patch.object(pr_publish, "run") as git,
            patch.object(pr_publish, "output", side_effect=[MERGE, f"{TREE} {TREE}"]) as read,
        ):
            pr_publish.index_merge(PR, Path(root) / "index", env)
            for call in git.call_args_list + read.call_args_list:
                self.assertEqual(call.kwargs["env"], {"PATH": "/bin"})

    def test_file_network_includes_new_files_without_writing_pr_files(self) -> None:
        root = Path(self.enterContext(TemporaryDirectory()))
        source = root / "source"
        output(["git", "init", "-q", str(source)])
        git = ["git", "-C", str(source)]
        identity = ["-c", "user.name=Test", "-c", "user.email=test@example.org"]
        output([*git, *identity, "commit", "--allow-empty", "--no-gpg-sign", "-qm", "Base"])
        (source / "new.ts").write_text("export const measured = true;\n")
        output([*git, "add", "--", "new.ts"])
        output([*git, *identity, "commit", "--no-gpg-sign", "-qm", "Source"])
        head, base, tree = output([*git, "rev-parse", "HEAD", "HEAD^", "HEAD^{tree}"]).split()
        sha = output([*git, *identity, "commit-tree", tree, "-p", base, "-p", head, "-m", "Tested merge"]).strip()
        output([*git, "update-ref", "refs/pull/17/merge", sha])
        env = dict(os.environ) | {
            "GIT_CONFIG_COUNT": "2",
            "GIT_CONFIG_KEY_0": f"url.file://{source}.insteadOf",
            "GIT_CONFIG_VALUE_0": f"https://github.com/{REPOSITORY}.git",
            "GIT_CONFIG_KEY_1": "uploadpack.allowFilter",
            "GIT_CONFIG_VALUE_1": "true",
        }
        destination = root / "index"
        self.assertEqual(pr_publish.index_merge(MergeHead(17, head, sha), destination, env), (tree, tree))
        self.assertEqual(output(["git", "-C", str(destination), "ls-files"]).splitlines(), ["new.ts"])
        self.assertEqual({path.name for path in destination.iterdir()}, {".git"})
        with self.assertRaisesRegex(ToolError, "Could not index"):
            pr_publish.index_merge(MergeHead(17, head, MERGE), root / "stale", env)


class Workflow(unittest.TestCase):
    def test_only_successful_ci_or_manual_dispatch_starts_trusted_publication(self) -> None:
        ci = load(".github/workflows/ci.yml")["jobs"]
        self.assertIn("coverage", ci["gate"]["needs"])
        self.assertFalse(any("id-token" in job.get("permissions", {}) for job in ci.values()))
        job = load(".github/workflows/pr-coverage.yml")["jobs"]["collect"]
        guard = " ".join(job["if"].split())
        context = {
            "github.repository": REPOSITORY,
            "github.ref": "refs/heads/main",
            "github.event_name": "workflow_run",
            "github.event.workflow_run.conclusion": "success",
        }
        self.assertTrue(selected(guard, context))
        self.assertFalse(selected(guard, context | {"github.event.workflow_run.conclusion": "failure"}))
        self.assertFalse(selected(guard, context | {"github.ref": "refs/heads/change"}))
        self.assertTrue(selected(guard, context | {"github.event_name": "workflow_dispatch"}))

    def test_actions_artifact_validation_and_oidc_are_in_different_trusted_jobs(self) -> None:
        workflow = load(".github/workflows/pr-coverage.yml")
        self.assertEqual(
            workflow["on"]["workflow_run"],
            {"workflows": [load(".github/workflows/ci.yml")["name"]], "types": ["completed"]},
        )
        jobs = workflow["jobs"]
        self.assertEqual(workflow["permissions"], {})
        self.assertNotIn("environment", jobs["collect"])
        self.assertNotIn("id-token", jobs["collect"]["permissions"])
        self.assertNotIn("environment", jobs["publish"])
        self.assertEqual(jobs["publish"]["permissions"]["id-token"], "write")
        for job in jobs.values():
            self.assertEqual(job["steps"][0]["with"], {"ref": "${{ github.sha }}", "persist-credentials": False})
        download = step(jobs["publish"], name="Read validated LCOV from this workflow run")
        self.assertEqual(download["with"]["digest-mismatch"], "error")
        self.assertEqual(download["with"]["name"], "validated-pr-coverage")
        self.assertNotIn("run-id", download["with"])
