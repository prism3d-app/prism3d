import io
import json
import os
import resource
import tarfile
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from tools.ci.coverage import codecov, pr_publish
from tools.ci.coverage.from_rwx import DEFINITION, REPOSITORY, RWX_URL
from tools.ci.visual_review import evidence, github
from tools.ci.visual_review.github import MergeHead, Target
from tools.process import ToolError, output
from tools.workflows import load, step

BASE, MERGE, HEAD = "a" * 40, "b" * 40, "c" * 40
TREE = "e" * 40
PR = Target(17, HEAD, MERGE, "d" * 32)
RECEIPT = {"id": 31, "run": PR.run_id, "unrelated": []}
REPORT = b"TN:\nSF:apps/printers/web/src/new.ts\nDA:1,1\nLF:1\nLH:1\nend_of_record\n"
RUN_OK = {"Result": "succeeded"}
TASK_OK = RUN_OK | {"FinishedSubStatus": "executed"}


class Publication(unittest.TestCase):
    def setUp(self) -> None:
        self.root = Path(self.enterContext(TemporaryDirectory()))
        self.event_path = self.root / "event.json"
        self.env = {
            "GITHUB_REPOSITORY": REPOSITORY,
            "GITHUB_REF": "refs/heads/main",
            "GITHUB_EVENT_NAME": "status",
            "GITHUB_EVENT_PATH": str(self.event_path),
            "GITHUB_OUTPUT": str(self.root / "output"),
            "RUNNER_TEMP": str(self.root),
            "PR_NUMBER": str(PR.number),
            "PR_HEAD": HEAD,
            "PR_MERGE": MERGE,
            "PR_BASE": BASE,
            "RWX_RECEIPT": json.dumps(RECEIPT),
            "RWX_ACCESS_TOKEN": "read-only",
        }
        self.pull: github.Document = {
            "state": "open",
            "head": {"sha": HEAD, "repo": {"full_name": "external/prism3d"}},
            "base": {"ref": "main"},
            "merge_commit_sha": MERGE,
            "mergeable": True,
        }
        self.commit: github.Document = {"sha": MERGE, "parents": [{"sha": BASE}, {"sha": HEAD}]}
        self.comparison: github.Document = {"merge_base_commit": {"sha": BASE}}
        self.statuses = [
            {
                "id": 31,
                "state": "success",
                "context": "RWX: Prism3D",
                "target_url": RWX_URL + PR.run_id,
                "creator": {"login": "rwx-integration[bot]"},
            }
        ]
        self.event = {
            "id": 31,
            "state": "success",
            "context": "RWX: Prism3D",
            "target_url": RWX_URL + PR.run_id,
            "sha": HEAD,
            "sender": {"login": "rwx-integration[bot]"},
        }
        self.event_path.write_text(json.dumps(self.event))
        self.run_prs = {PR.run_id: PR.number}
        self.tasks = dict.fromkeys(("selection", "coverage", "coverage-gate"), TASK_OK)
        self.run_status = RUN_OK
        self.merge_receipt = f"{MERGE} {BASE} {HEAD}\n"
        self.selected = 'coverage-owners=["printers-web"]\n'
        self.archive = [("printers-web.lcov", REPORT)]
        self.targeted: list[str] = []
        self.downloaded: list[str] = []
        self.baseline = self.enterContext(patch.object(codecov, "wait_for_baseline"))
        self.enterContext(patch.object(github, "request", self.request))
        self.enterContext(patch.object(github, "listing", return_value=self.statuses))
        self.rwx_cli = self.enterContext(patch.object(evidence, "rwx", side_effect=self.rwx))
        self.enterContext(patch.object(resource, "setrlimit"))

    def request(self, path: str) -> github.Document:
        return {
            "pulls/17": self.pull,
            f"git/commits/{MERGE}": self.commit,
            f"compare/{BASE}...{HEAD}?per_page=1&page=2": self.comparison,
        }[path]

    def rwx(self, *args: str) -> str:
        match args:
            case ("results", run_id, "--json"):
                number = str(self.run_prs[run_id])
                return json.dumps(
                    {
                        "RunID": run_id,
                        "RepositorySlug": REPOSITORY,
                        "DefinitionPath": DEFINITION,
                        "Trigger": "github.pull_request",
                        "CommitSha": HEAD,
                        "TargetedTaskKeys": self.targeted,
                        "Init": {"pr-number": number, "head-sha": HEAD, "merge-sha": f"refs/pull/{number}/merge"},
                        "Status": self.run_status,
                        "Tasks": [{"Key": k, "Status": v} for k, v in self.tasks.items()],
                    }
                )
            case ("artifacts", "download", PR.run_id, "--task", "selection", key, "--output", destination):
                self.downloaded.append(key)
                Path(destination).write_text({"selection": self.selected, "merge": self.merge_receipt}[key])
            case ("artifacts", "download", PR.run_id, "--task", "coverage", "owner-reports", "--output", destination):
                self.downloaded.append("owner-reports")
                with tarfile.open(destination, "w:gz") as archive:
                    for name, contents in self.archive:
                        info = tarfile.TarInfo(name)
                        info.size = len(contents)
                        archive.addfile(info, io.BytesIO(contents))
            case _:
                raise AssertionError(args)
        return ""

    def outputs(self) -> dict[str, str]:
        path = Path(self.env["GITHUB_OUTPUT"])
        return dict(line.split("=", 1) for line in path.read_text().splitlines()) if path.exists() else {}

    def authorize_notification(self, target: str) -> dict[str, str]:
        output_file = self.root / "notification-output"
        output_file.unlink(missing_ok=True)
        pr_publish.execute("notification-target", self.env | {"PR_TARGET": target, "GITHUB_OUTPUT": str(output_file)})
        return dict(line.split("=", 1) for line in output_file.read_text().splitlines()) if output_file.exists() else {}

    def test_only_verified_reports_for_the_tested_merge_reach_the_publisher(self) -> None:
        pr_publish.execute("collect", self.env)
        self.assertEqual(
            self.outputs(),
            {
                "number": "17",
                "head": HEAD,
                "merge": MERGE,
                "base": BASE,
                "owners": '["printers-web"]',
                "receipt": json.dumps(RECEIPT),
            },
        )
        (lcov,) = (self.root / "pr-coverage").iterdir()
        self.assertEqual(lcov.read_bytes(), REPORT)
        self.assertEqual(self.downloaded, ["merge", "selection", "owner-reports"])
        self.assertEqual(self.baseline.call_args.args[1:3], (BASE, REPOSITORY))
        self.assertIn("printers-web", self.baseline.call_args.args[3])
        self.assertIn("host-web", self.baseline.call_args.args[3])

    def test_a_lightweight_run_with_no_selected_coverage_skips_publication(self) -> None:
        self.selected = "coverage-owners=[]\n"
        self.tasks = {"selection": TASK_OK}
        pr_publish.execute("collect", self.env)
        self.assertEqual(self.outputs(), {})
        self.assertEqual(self.downloaded, ["merge", "selection"])
        self.baseline.assert_not_called()

    def test_manual_dispatch_can_republish_the_current_completed_run(self) -> None:
        self.event_path.write_text(json.dumps({"inputs": {"pr_number": "17"}}))
        pr_publish.execute("collect", self.env | {"GITHUB_EVENT_NAME": "workflow_dispatch"})
        self.assertEqual(self.outputs()["merge"], MERGE)

    def test_empty_selection_cannot_hide_coverage_tasks(self) -> None:
        self.selected = "coverage-owners=[]\n"
        with self.assertRaises(pr_publish.CoverageEvidenceError):
            pr_publish.execute("collect", self.env)
        self.assertEqual(self.downloaded, ["merge", "selection"])
        self.assertEqual(self.outputs(), {})

    def test_missing_or_cached_coverage_tasks_are_not_valid_evidence(self) -> None:
        for tasks in (
            {"selection": TASK_OK, "coverage": TASK_OK},
            self.tasks | {"coverage": {"Result": "succeeded", "FinishedSubStatus": "cache-hit"}},
            self.tasks | {"coverage-gate": {"Result": "failed", "FinishedSubStatus": "executed"}},
        ):
            with self.subTest(tasks=tasks), self.assertRaisesRegex(ToolError, "coverage evidence"):
                self.tasks = tasks
                pr_publish.execute("collect", self.env)
        self.assertNotIn("owner-reports", self.downloaded)
        self.assertEqual(self.outputs(), {})

    def test_failed_and_cancelled_runs_cannot_publish(self) -> None:
        self.event_path.write_text(json.dumps({"inputs": {"pr_number": "17"}}))
        manual = self.env | {"GITHUB_EVENT_NAME": "workflow_dispatch"}
        for status in ("failed", "cancelled"):
            with self.subTest(status=status):
                self.run_status = {"Result": status}
                pr_publish.execute("collect", manual)
        self.assertEqual(self.downloaded, [])
        self.assertEqual(self.outputs(), {})

    def test_pending_latest_run_does_not_fall_back(self) -> None:
        terminal = self.statuses[0]
        self.statuses[:] = [terminal | {"state": "pending"}, terminal]
        pr_publish.execute("collect", self.env)
        self.assertEqual(self.downloaded, [])
        self.assertEqual(self.outputs(), {})

    def test_targeted_latest_run_is_not_publishable(self) -> None:
        self.targeted = ["coverage"]
        with self.assertRaises(ValueError):
            pr_publish.execute("collect", self.env)
        self.assertEqual(self.downloaded, [])
        self.assertEqual(self.outputs(), {})

    def test_rwx_read_failure_after_discovery_is_not_a_successful_skip(self) -> None:
        self.rwx_cli.side_effect = [self.rwx("results", PR.run_id, "--json"), ValueError]
        with self.assertRaises(ToolError):
            pr_publish.execute("collect", self.env)
        self.assertEqual(self.downloaded, [])
        self.assertEqual(self.outputs(), {})

    def test_non_success_and_unrelated_statuses_never_read_rwx(self) -> None:
        for change in (
            {"state": "pending"},
            {"state": "failure"},
            {"state": "error"},
            {"context": "RWX: Prism3D Main coverage"},
            {"sender": {"login": "other-bot"}},
        ):
            with self.subTest(change=change):
                self.event_path.write_text(json.dumps(self.event | change))
                pr_publish.execute("collect", self.env)
        self.rwx_cli.assert_not_called()
        self.assertEqual(self.outputs(), {})

    def test_a_lookalike_run_url_cannot_be_read(self) -> None:
        self.event_path.write_text(json.dumps(self.event | {"target_url": "https://example.org/" + PR.run_id}))
        with self.assertRaises(ValueError):
            pr_publish.execute("collect", self.env)
        self.rwx_cli.assert_not_called()

    def test_success_event_does_not_adopt_a_newer_run_on_the_same_pr(self) -> None:
        newer = "f" * 32
        self.run_prs[newer] = PR.number
        self.statuses.insert(0, self.statuses[0] | {"id": 32, "target_url": RWX_URL + newer})
        pr_publish.execute("collect", self.env)
        self.assertEqual(self.outputs(), {})
        self.assertEqual(self.downloaded, [])

    def test_success_event_for_an_old_head_skips_the_updated_pr(self) -> None:
        self.pull["head"]["sha"] = "0" * 40
        pr_publish.execute("collect", self.env)
        self.assertEqual(self.outputs(), {})
        self.assertEqual(self.downloaded, [])

    def test_success_event_waits_briefly_for_unknown_mergeability(self) -> None:
        self.pull["mergeable"] = None

        def ready(_: int) -> None:
            self.pull["mergeable"] = True

        with patch("tools.ci.visual_review.github.sleep", side_effect=ready) as delay:
            pr_publish.execute("collect", self.env)
        delay.assert_called_once_with(2)
        self.assertEqual(self.outputs()["merge"], MERGE)

    def test_unsettled_mergeability_blocks_publication_after_bounded_retries(self) -> None:
        self.pull["mergeable"] = None
        with (
            patch("tools.ci.visual_review.github.sleep") as delay,
            self.assertRaisesRegex(ToolError, "has not computed mergeability"),
        ):
            pr_publish.execute("collect", self.env)
        self.assertEqual(delay.call_count, 3)
        self.assertEqual(self.downloaded, [])
        self.assertEqual(self.outputs(), {})

    def test_newer_status_from_another_pr_on_the_same_head_does_not_hide_the_notified_run(self) -> None:
        newer = "f" * 32
        self.run_prs[newer] = 18
        self.statuses.insert(0, self.statuses[0] | {"id": 32, "target_url": RWX_URL + newer})
        pr_publish.execute("collect", self.env)
        outputs = self.outputs()
        self.assertEqual(outputs["number"], "17")
        self.assertEqual(json.loads(outputs["receipt"]), RECEIPT | {"unrelated": [newer]})
        with patch.object(pr_publish, "index_merge", return_value=(TREE, TREE)):
            pr_publish.execute("prepare", self.env | {"RWX_RECEIPT": outputs["receipt"]})
        self.assertEqual(self.authorize_notification(self.outputs()["target"]), {"commit": HEAD})

    def test_same_head_with_a_new_test_merge_cannot_use_old_reports(self) -> None:
        self.merge_receipt = f"{'0' * 40} {BASE} {HEAD}"
        pr_publish.execute("collect", self.env)
        self.assertEqual(self.downloaded, ["merge"])
        self.assertEqual(self.outputs(), {})

    def test_report_inputs_reject_a_wrong_parent_or_forged_owner_file(self) -> None:
        parents = self.commit["parents"]
        self.commit["parents"] = [{"sha": HEAD}, {"sha": BASE}]
        with self.assertRaisesRegex(ToolError, "coverage evidence"):
            pr_publish.execute("collect", self.env)
        self.commit["parents"] = parents
        self.archive = [("../printers-web.lcov", REPORT)]
        with self.assertRaisesRegex(ToolError, "coverage evidence"):
            pr_publish.execute("collect", self.env)
        self.assertFalse((self.root / "printers-web.lcov").exists())
        self.assertEqual(self.outputs(), {})

    def test_a_missing_report_cannot_trigger_publication(self) -> None:
        self.archive = []
        with self.assertRaisesRegex(ToolError, "coverage evidence"):
            pr_publish.execute("collect", self.env)
        self.assertEqual(self.outputs(), {})
        self.baseline.assert_not_called()

    def test_a_partial_report_cannot_publish_without_the_exact_base(self) -> None:
        self.baseline.side_effect = ToolError("no baseline for the exact first parent")
        with self.assertRaisesRegex(ToolError, "exact first parent"):
            pr_publish.execute("collect", self.env)
        self.assertEqual(self.outputs(), {})

    def test_no_upload_or_notification_if_the_open_pr_changed(self) -> None:
        with patch.object(pr_publish, "index_merge", return_value=(TREE, TREE)) as index:
            self.pull["merge_commit_sha"] = "0" * 40
            pr_publish.execute("prepare", self.env)
            index.assert_not_called()
            self.assertEqual(self.outputs(), {})
            self.pull["merge_commit_sha"] = MERGE
            pr_publish.execute("prepare", self.env)
            index.assert_called_once_with(MergeHead(17, HEAD, MERGE), self.root / "pr-coverage-tree", self.env)
        upload_target = self.outputs()["target"]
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
                "rwx": RECEIPT,
            },
        )
        self.assertEqual(self.authorize_notification(upload_target), {"commit": HEAD})
        self.pull["merge_commit_sha"] = "0" * 40
        self.assertEqual(self.authorize_notification(upload_target), {})
        self.pull["merge_commit_sha"] = MERGE
        self.pull["state"] = "closed"
        self.assertEqual(self.authorize_notification(upload_target), {})

    def test_new_rwx_status_for_the_same_merge_blocks_upload_and_notification(self) -> None:
        with patch.object(pr_publish, "index_merge", return_value=(TREE, TREE)) as index:
            pr_publish.execute("prepare", self.env)
            upload_target = self.outputs()["target"]
            Path(self.env["GITHUB_OUTPUT"]).unlink()
            self.statuses.insert(0, self.statuses[0] | {"id": 32})
            pr_publish.execute("prepare", self.env)
            index.assert_called_once()
        self.assertEqual(self.outputs(), {})
        self.assertEqual(self.authorize_notification(upload_target), {})

    def test_different_trees_or_merge_bases_can_only_publish_a_merge_report(self) -> None:
        for tree, merge_base in (("f" * 40, BASE), (TREE, "0" * 40)):
            with self.subTest(tree=tree, merge_base=merge_base):
                self.comparison["merge_base_commit"] = {"sha": merge_base}
                with patch.object(pr_publish, "index_merge", return_value=(TREE, tree)):
                    pr_publish.execute("prepare", self.env)
                upload_target = self.outputs()["target"]
                target = json.loads(upload_target)
                self.assertEqual((target["commit"], target["head"], target["base"]), (MERGE, HEAD, BASE))
                self.assertEqual(self.authorize_notification(upload_target), {"commit": MERGE})

    def test_notification_rejects_a_commit_outside_the_verified_pair(self) -> None:
        target = json.dumps({"number": "17", "head": HEAD, "merge": MERGE, "commit": BASE})
        with self.assertRaises(ValueError):
            self.authorize_notification(target)
        self.assertFalse((self.root / "notification-output").exists())

    def test_untrusted_workflow_cannot_collect_or_prepare(self) -> None:
        for command in ("collect", "prepare", "notification-target"):
            with self.assertRaisesRegex(ToolError, "trusted main"):
                pr_publish.execute(command, self.env | {"GITHUB_REF": "refs/pull/17/merge"})
        self.assertEqual(self.downloaded, [])


class TreeIndex(unittest.TestCase):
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
    def test_actions_artifact_validation_and_oidc_are_in_different_trusted_jobs(self) -> None:
        workflow = load(".github/workflows/pr-coverage.yml")
        self.assertEqual(
            workflow["on"]["workflow_run"],
            {"workflows": [load(".github/workflows/repository.yml")["name"]], "types": ["completed"]},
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
