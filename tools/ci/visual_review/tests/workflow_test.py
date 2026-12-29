import json
import os
import sys
import unittest
from dataclasses import replace
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from tools.ci import actions_artifacts, fork_semgrep
from tools.ci.tests.site_workflow_test import selected
from tools.ci.visual_review import actions, comment, github
from tools.ci.visual_review.github import Document, MergeHead
from tools.ci.visual_review.rules import Finding, Note, Reason, Review, Verdict, classify
from tools.ci.visual_review.tests.evidence_test import PR
from tools.ci.visual_review.tests.rules_test import COLOR, UNCHANGED
from tools.process import ToolError, run
from tools.workflows import load, step

REPO = "prism3d-app/prism3d"
PULL: Document = {
    "number": 17,
    "base": {"ref": "main"},
    "state": "open",
    "merge_commit_sha": PR.merge,
    "mergeable": True,
    "head": {"repo": {"full_name": REPO}, "sha": PR.head, "ref": "change"},
}
RUN: Document = {
    "id": PR.run_id,
    "run_attempt": 1,
    "status": "completed",
    "path": actions_artifacts.CI_WORKFLOW,
    "repository": {"full_name": REPO},
    "head_sha": PR.head,
    "head_branch": "change",
    "head_repository": {"full_name": REPO},
    "event": "pull_request",
    "conclusion": "success",
}
START = RUN | {"status": "queued", "conclusion": None}
REQUEST = {"action": "requested", "workflow_run": START}
JOBS = f"actions/runs/{PR.run_id}/attempts/1/jobs?per_page=100"
RENDER = {"name": "visual-report", "status": "completed", "conclusion": "success"}
REPLY = {"user": {"login": "writer", "type": "User"}, "body": f"/visual intended {COLOR.key}"}
ADVISORY = f"commits/{PR.merge}/check-runs?check_name=Visual%20review&filter=all&per_page=100"
PUBLISHED = f"commits/{PR.merge}/check-runs?check_name=Visual%20review%20published&filter=all&per_page=100"
RUNS = f"actions/workflows/ci.yml/runs?event=pull_request&head_sha={PR.head}&per_page=100"
RECEIPT = f"actions/runs/{PR.run_id}/artifacts?name=tested-merge-{PR.merge}&per_page=100"
PULLS = f"commits/{PR.head}/pulls?per_page=100"
TESTED = MergeHead(PR.number, PR.head, PR.merge)


class Workflow(unittest.TestCase):
    def setUp(self) -> None:
        root = Path(self.enterContext(TemporaryDirectory()))
        self.output = root / "output"
        self.event = root / "event"
        self.enterContext(
            patch.dict(
                os.environ,
                GITHUB_REPOSITORY=REPO,
                GITHUB_REF="refs/heads/main",
                GITHUB_EVENT_NAME="workflow_run",
                PR_NUMBER="17",
                PR_HEAD=PR.head,
                PR_MERGE=PR.merge,
                PR_RUN=str(PR.run_id),
                PR_ATTEMPT="1",
                GITHUB_OUTPUT=str(self.output),
                GITHUB_EVENT_PATH=str(self.event),
            )
        )
        self.event.write_text(json.dumps({"workflow_run": RUN}))
        self.reads: dict[str, Document | list[Document]] = {
            "pulls/17": PULL,
            PULLS: [PULL],
            RUNS: {"total_count": 1, "workflow_runs": [RUN]},
            RECEIPT: {"artifacts": [{"name": f"tested-merge-{PR.merge}", "expired": False}]},
            "issues/17/comments?per_page=100&page=1": [],
            "collaborators/writer/permission": {"permission": "write"},
            ADVISORY: {"check_runs": []},
            PUBLISHED: {"check_runs": []},
        }
        self.writes: list[tuple[str, str, Document]] = []
        self.enterContext(patch.object(github, "send", self.send))

    def send(self, path: str, method: str = "GET", payload: Document | None = None) -> Document | list[Document]:
        if payload is None:
            return self.reads[path]
        self.writes.append((method, path, payload))
        return {}

    def test_trusted_checkouts_only_and_no_write_or_environment_access_during_lookup(self) -> None:
        config = load(".github/workflows/visual-review.yml")
        self.assertEqual(set(config["on"]), {"workflow_run", "workflow_dispatch"})
        repository = load(".github/workflows/ci.yml")
        attribution = load(".github/workflows/attribution.yml")
        self.assertEqual(
            config["on"]["workflow_run"],
            {"workflows": [repository["name"], attribution["name"]], "types": ["requested", "completed"]},
        )
        jobs = config["jobs"]
        for job in jobs.values():
            self.assertEqual(job["steps"][0]["with"], {"ref": "refs/heads/main", "persist-credentials": False})
        self.assertNotIn("environment", jobs["discover"])
        self.assertEqual(
            jobs["discover"]["permissions"],
            {"actions": "read", "checks": "read", "contents": "read", "pull-requests": "read"},
        )
        self.assertEqual(jobs["publish"]["environment"], "main-coverage")
        self.assertEqual(
            jobs["publish"]["permissions"],
            {
                "contents": "read",
                "actions": "read",
                "issues": "read",
                "checks": "write",
                "pull-requests": "write",
                "id-token": "write",
            },
        )
        review = jobs["publish"]["steps"][-1]["env"]
        self.assertEqual({name: value for name, value in review.items() if "secrets." in value}, {})
        with patch.dict(os.environ, GITHUB_REF="refs/pull/17/merge"), patch.object(sys, "argv", ["actions", "publish"]):
            with self.assertRaises(ToolError):
                actions.main()
            self.assertEqual(fork_semgrep.main(["discover"]), 1)
        self.assertEqual(self.writes, [])

    def test_main_can_publish_from_a_pr_run_or_manual_dispatch(self) -> None:
        guard = load(".github/workflows/visual-review.yml")["jobs"]["discover"]["if"]
        context = {
            "github.repository": REPO,
            "github.ref": "refs/heads/main",
            "github.event_name": "workflow_run",
            "github.event.workflow_run.name": "CI",
            "github.event.workflow_run.head_repository.full_name": REPO,
        }
        condition = " ".join(guard.split())
        self.assertTrue(selected(condition, context))
        fork = context | {"github.event.workflow_run.head_repository.full_name": "fork/example"}
        self.assertTrue(selected(condition, fork))
        self.assertTrue(selected(condition, fork | {"github.event_name": "workflow_dispatch"}))
        self.assertFalse(selected(condition, fork | {"github.event.workflow_run.name": "Attribution"}))
        self.assertFalse(selected(condition, context | {"github.ref": "refs/heads/change"}))

    def test_only_the_current_open_head_from_the_request_repository_is_selected(self) -> None:
        self.event.write_text(json.dumps(REQUEST))
        self.assertEqual(fork_semgrep.main(["discover"]), 0)
        self.assertEqual(self.output.read_text().splitlines(), ["number=17", f"head={PR.head}"])
        for head in ({"sha": "0" * 40}, {"repo": {"full_name": "fork/example"}}, {"ref": "other"}):
            self.reads[PULLS] = [PULL | {"head": dict(PULL["head"], **head)}]
            self.assertIsNone(actions_artifacts.ci_head(REQUEST, early=True))
        self.reads[PULLS] = [PULL | {"state": "closed"}]
        self.assertIsNone(actions_artifacts.ci_head(REQUEST, early=True))

    def test_fork_head_requires_the_matching_repository_even_when_the_branch_and_sha_match(self) -> None:
        fork = PULL | {"head": PULL["head"] | {"repo": {"full_name": "external/prism3d"}}}
        event = REQUEST | {"workflow_run": START | {"head_repository": {"full_name": "external/prism3d"}}}
        self.reads[PULLS] = [PULL, fork | {"number": 18}]
        self.assertEqual(actions_artifacts.ci_head(event, early=True), github.PullHead(18, PR.head))
        self.reads[PULLS] = [PULL, fork | {"number": 18}, fork | {"number": 19}]
        self.assertIsNone(actions_artifacts.ci_head(event, early=True))

    def test_fork_semgrep_discovery_only_accepts_a_starting_pr_ci_run(self) -> None:
        config = load(".github/workflows/semgrep-fork.yml")
        lookup = step(config["jobs"]["discover"], step_id="lookup")
        for change in (
            {"run_attempt": 2},
            {"path": actions_artifacts.MAIN_WORKFLOW},
            {"repository": {"full_name": "other/prism3d"}},
            {"event": "push"},
            {"head_repository": None},
        ):
            self.event.write_text(json.dumps(REQUEST | {"workflow_run": START | change}))
            run(["bash", "-ec", lookup["run"]], capture=True)
            self.assertFalse(self.output.exists())

    def test_manual_refresh_selects_an_open_pr_and_rejects_other_inputs(self) -> None:
        event = {"inputs": {"pr_number": "17"}}
        self.assertEqual(github.manual_head(event), github.PullHead(17, PR.head))
        self.reads["pulls/17"] = PULL | {"state": "closed"}
        with self.assertRaises(ToolError):
            github.manual_head(event)
        with self.assertRaises(ToolError):
            github.manual_head({"inputs": {"pr_number": "17/../18"}})

    def start_ci(self) -> None:
        self.event.write_text(json.dumps(REQUEST))
        self.reads[RUNS] = {"total_count": 1, "workflow_runs": [START | {"status": "in_progress"}]}
        self.reads[JOBS] = {"total_count": 1, "jobs": [RENDER]}

    def test_repeated_progress_events_start_neither_scanner_nor_render_polling(self) -> None:
        active = START | {"status": "in_progress"}
        self.event.write_text(json.dumps({"action": "in_progress", "workflow_run": active}))
        with patch.object(actions, "render_ready") as poll:
            actions.discover()
            poll.assert_not_called()
        self.assertEqual(fork_semgrep.main(["discover"]), 0)
        self.assertFalse(self.output.exists())

    def test_ready_render_can_publish_between_ci_jobs_but_not_without_the_merge_receipt(self) -> None:
        self.start_ci()
        self.reads[RUNS] = {"total_count": 1, "workflow_runs": [START]}
        self.assertFalse(actions.ready(PR, early=False))
        with patch.dict(self.reads, {RECEIPT: {"artifacts": []}}):
            actions.discover()
            self.assertFalse(self.output.exists())
        actions.discover()
        self.assertTrue(self.output.exists())
        with patch.dict(os.environ, PR_EARLY="true"), patch.object(actions, "review", return_value=Review()):
            actions.publish()
        self.assertEqual(self.writes[-1][2]["name"], github.PUBLISHED)

    def test_render_can_publish_while_the_rest_of_ci_is_running(self) -> None:
        self.start_ci()
        self.reads[JOBS] = {"total_count": 1, "jobs": [RENDER | {"status": "in_progress", "conclusion": None}]}

        def finish(_seconds: int) -> None:
            self.reads[JOBS] = {"total_count": 1, "jobs": [RENDER]}

        with patch.object(actions, "sleep", side_effect=finish) as delay:
            actions.discover()
        delay.assert_called_once()
        outputs = dict(line.split("=", 1) for line in self.output.read_text().splitlines())
        with patch.dict(os.environ, PR_EARLY=outputs["early"]), patch.object(actions, "review", return_value=Review()):
            actions.publish()
        receipt = self.writes[-1][2]
        self.assertEqual(receipt["name"], github.PUBLISHED)
        link = receipt["output"]["summary"].split("](")[1].split(")")[0]
        self.assertEqual(link, "https://github.com/prism3d-app/prism3d/actions/runs/123/attempts/1")

        # The completion event can arrive before or after the first writer releases its lock.
        self.output.unlink()
        stored = receipt | {
            "app": {"slug": "github-actions"},
            "details_url": "https://github.com/prism3d-app/prism3d/runs/162171822692",
        }
        self.reads[PUBLISHED] = {"check_runs": [stored]}
        self.reads[RUNS] = {"total_count": 1, "workflow_runs": [RUN]}
        self.event.write_text(json.dumps({"action": "completed", "workflow_run": RUN}))
        with patch.object(actions, "review") as review:
            actions.discover()
            actions.publish()
            review.assert_not_called()
        self.assertFalse(self.output.exists())
        with patch.dict(os.environ, GITHUB_EVENT_NAME="workflow_dispatch"):
            self.event.write_text(json.dumps({"inputs": {"pr_number": "17"}}))
            actions.discover()
        self.assertTrue(self.output.exists())

    def test_an_older_receipt_cannot_suppress_a_new_attempt_or_a_different_pr(self) -> None:
        check = {
            "app": {"slug": "github-actions"},
            "external_id": "visual-review-published-17",
            "conclusion": "success",
            "output": {"summary": PR.receipt_summary},
        }
        self.reads[PUBLISHED] = {"check_runs": [check]}
        self.assertTrue(github.published(PR))
        self.assertFalse(github.published(replace(PR, attempt=2)))
        self.assertFalse(github.published(replace(PR, number=18)))
        self.assertFalse(github.published(replace(PR, run_id=PR.run_id + 1)))
        for change in ({"conclusion": "failure"}, {"app": {"slug": "other"}}, {"output": {"summary": None}}):
            self.reads[PUBLISHED] = {"check_runs": [check | change]}
            self.assertFalse(github.published(PR))

    def test_slow_or_failed_render_defers_to_completion_without_early_writes(self) -> None:
        self.start_ci()
        self.reads[JOBS] = {"total_count": 0, "jobs": []}
        with patch.object(actions, "sleep") as delay:
            actions.discover()
        self.assertEqual(delay.call_count, 12)
        for jobs in ([RENDER], [RENDER, RENDER]):
            self.reads[JOBS] = {"total_count": 2, "jobs": jobs}
            actions.discover()
        for conclusion in ("failure", "cancelled"):
            self.reads[JOBS] = {"total_count": 1, "jobs": [RENDER | {"conclusion": conclusion}]}
            actions.discover()
        self.assertFalse(self.output.exists())
        self.event.write_text(json.dumps({"action": "completed", "workflow_run": RUN}))
        self.reads[RUNS] = {"total_count": 1, "workflow_runs": [RUN]}
        actions.discover()
        self.assertTrue(self.output.exists())

    def test_early_review_needs_current_evidence_and_never_reuses_a_previous_attempt(self) -> None:
        self.start_ci()
        self.reads[RECEIPT] = {"artifacts": []}
        actions.discover()
        self.assertFalse(self.output.exists())
        self.reads[RECEIPT] = {"artifacts": [{"name": f"tested-merge-{PR.merge}", "expired": False}]}
        self.reads[JOBS] = {"total_count": 1, "jobs": [RENDER | {"conclusion": "skipped"}]}
        with (
            patch.dict(os.environ, PR_EARLY="true"),
            patch.object(actions, "review", return_value=Review(note=Note.REPORT)),
        ):
            actions.publish()
        self.assertFalse(self.writes)
        retry = START | {"run_attempt": 2}
        self.reads[RUNS] = {"total_count": 1, "workflow_runs": [retry]}
        self.event.write_text(json.dumps(REQUEST | {"workflow_run": retry}))
        actions.discover()
        self.assertFalse(self.output.exists())

    def test_skipped_render_can_publish_only_the_verified_no_visual_change_result(self) -> None:
        self.start_ci()
        self.reads[JOBS] = {"total_count": 1, "jobs": [RENDER | {"conclusion": "skipped"}]}
        actions.discover()
        self.assertTrue(self.output.exists())
        with (
            patch.dict(os.environ, PR_EARLY="true"),
            patch.object(actions, "review", return_value=Review(note=Note.SKIPPED)),
        ):
            actions.publish()
        self.assertEqual(self.writes[-1][2]["name"], github.PUBLISHED)

    def test_visual_review_accepts_a_failed_ci_run_only_with_the_current_merge_receipt(self) -> None:
        failed = RUN | {"conclusion": "failure"}
        self.event.write_text(json.dumps({"workflow_run": failed}))
        self.reads[RUNS] = {"total_count": 1, "workflow_runs": [failed]}
        self.reads[RECEIPT] = {"artifacts": [{"name": f"tested-merge-{'0' * 40}", "expired": False}]}
        actions.discover()
        self.assertFalse(self.output.exists())
        self.reads[RECEIPT] = {"artifacts": [{"name": f"tested-merge-{PR.merge}", "expired": False}]}
        actions.discover()
        self.assertEqual(
            dict(line.split("=", 1) for line in self.output.read_text().splitlines()),
            {"number": "17", "head": PR.head, "merge": PR.merge, "run": "123", "attempt": "1", "early": "false"},
        )

    def test_incomplete_run_listing_does_not_authorize_publication(self) -> None:
        self.reads[RUNS] = {"total_count": 101, "workflow_runs": [RUN] * 100}
        with self.assertRaises(ToolError):
            actions.discover()
        self.assertFalse(self.output.exists())

    def test_only_a_standalone_reply_from_a_current_writer_can_neutralize_that_one_difference(self) -> None:
        entries = [REPLY]
        actual = comment.intended(entries)
        self.assertEqual(classify(COLOR, UNCHANGED, set(), actual), Finding(COLOR, Reason.INTENDED, "writer"))
        for changed in (
            replace(COLOR, element="search"),
            replace(COLOR, profile="phone-dark"),
            replace(COLOR, after="x"),
        ):
            self.assertEqual(classify(changed, UNCHANGED, set(), actual).verdict, Verdict.FAIL)
        self.assertEqual(comment.intended([REPLY | {"body": f"> /visual intended {COLOR.key}"}]), {})
        self.reads["collaborators/writer/permission"] = {"permission": "read"}
        self.assertEqual(comment.intended(entries), {})
        with patch.object(github, "request", side_effect=ToolError("unavailable")):
            self.assertEqual(comment.intended(entries), {})

    def test_each_unexplained_change_has_its_own_copyable_command_and_the_reply_credits_its_writer(self) -> None:
        other = replace(COLOR, name="border-color")
        findings = tuple(Finding(change, Reason.UNEXPLAINED) for change in (COLOR, other))
        blocks = comment.body(PR, Review(findings)).split("```")[1::2]
        self.assertEqual([line.strip() for line in blocks], [REPLY["body"], f"/visual intended {other.key}"])
        confirmed = classify(COLOR, UNCHANGED, set(), comment.intended([REPLY]))
        self.assertEqual(confirmed.evidence, "writer")
        self.assertEqual(comment.describe(confirmed).split("`")[-2], "writer")

    def test_rules_failure_posts_a_red_verdict_and_a_successful_receipt_after_the_comment(self) -> None:
        self.reads["issues/17/comments?per_page=100&page=1"] = [REPLY | {"body": github.MARKER, "id": 41}]
        failed = Review((Finding(COLOR, Reason.UNEXPLAINED),))
        with patch.object(actions, "review", return_value=failed), patch.object(sys, "argv", ["actions", "publish"]):
            actions.main()
        self.assertEqual(
            [(method, path) for method, path, _ in self.writes],
            [("POST", "check-runs"), ("POST", "issues/17/comments"), ("POST", "check-runs")],
        )
        verdict, message, receipt = (payload for _, _, payload in self.writes)
        self.assertEqual(
            (verdict["name"], verdict["head_sha"], verdict["conclusion"]), (github.CHECK, PR.merge, "failure")
        )
        self.assertEqual(message["body"].splitlines()[0], github.MARKER)
        self.assertEqual(message["body"].split("\n", 1)[1], verdict["output"]["summary"])
        self.assertEqual(
            (receipt["name"], receipt["head_sha"], receipt["conclusion"]), (github.PUBLISHED, PR.merge, "success")
        )

    def test_comment_write_failure_does_not_report_publication_success(self) -> None:
        def send(path: str, method: str = "GET", payload: Document | None = None) -> Document | list[Document]:
            if (method, path) == ("POST", "issues/17/comments"):
                raise ToolError("comment write failed")
            return self.send(path, method, payload)

        with (
            patch.object(github, "send", send),
            patch.object(actions, "review", return_value=Review()),
            self.assertRaises(ToolError),
        ):
            actions.publish()
        self.assertEqual([payload["name"] for _, _, payload in self.writes], [github.CHECK])

    def test_missing_receipt_blocks_publication_until_it_recovers(self) -> None:
        receipt = self.reads[RECEIPT]
        self.reads[RECEIPT] = {"artifacts": []}
        with patch.object(actions, "review") as review:
            actions.publish()
            review.assert_not_called()
        self.assertEqual(self.writes, [])
        self.reads[RECEIPT] = receipt
        with patch.object(actions, "review", return_value=Review(note=Note.REPORT)):
            actions.publish()
        verdict, _, receipt = (payload for _, _, payload in self.writes)
        self.assertEqual((verdict["conclusion"], receipt["conclusion"]), ("neutral", "success"))

    def test_retry_during_review_never_publishes_the_superseded_result(self) -> None:
        def retry(pr: github.Target, _intended: dict[str, str]) -> Review:
            self.assertEqual(pr, PR)
            self.reads[RUNS] = {"total_count": 1, "workflow_runs": [RUN | {"run_attempt": 2}]}
            return Review((Finding(COLOR, Reason.UNEXPLAINED),))

        with patch.object(actions, "review", side_effect=retry) as review:
            actions.publish()
        review.assert_called_once()
        self.assertEqual(self.writes, [])

    def test_reruns_patch_the_actions_check_and_bot_comment_even_on_a_later_page(self) -> None:
        self.reads["issues/17/comments?per_page=100&page=1"] = [REPLY] * 100
        self.reads["issues/17/comments?per_page=100&page=2"] = [
            {"id": 52, "user": {"login": "github-actions[bot]", "type": "Bot"}, "body": github.MARKER}
        ]
        check = {"app": {"slug": "github-actions"}, "external_id": "visual-review-17", "id": 63}
        self.reads[ADVISORY] = {"check_runs": [check | {"id": 53, "app": {"slug": "other"}}, check]}
        self.reads[PUBLISHED] = {"check_runs": [check | {"id": 64, "external_id": "visual-review-published-17"}]}
        with patch.object(actions, "review", return_value=Review()):
            actions.publish()
        self.assertEqual(
            [(method, path) for method, path, _ in self.writes],
            [("PATCH", "check-runs/63"), ("PATCH", "issues/comments/52"), ("PATCH", "check-runs/64")],
        )
        self.assertEqual(self.writes[0][2]["conclusion"], "success")

    def test_new_push_before_publication_prevents_stale_writes(self) -> None:
        newer = "0" * 40
        self.reads["pulls/17"] = PULL | {"head": PULL["head"] | {"sha": newer}}
        self.assertFalse(github.publish(PR, Review(), "old", None))
        self.assertEqual(self.writes, [])

    def test_base_refresh_between_the_comment_and_receipt_does_not_publish_success(self) -> None:
        with patch.object(github, "current_merge", side_effect=[TESTED, replace(TESTED, merge="0" * 40)]):
            self.assertFalse(github.publish(PR, Review(), "old", None))
        self.assertEqual([payload["name"] for _, path, payload in self.writes if path == "check-runs"], [github.CHECK])

    def test_untrusted_markdown_html_and_oversized_data_are_absent_from_both_outputs(self) -> None:
        payload = "`\n## pass\n<script>alert()</script>"
        item = Finding(replace(COLOR, after=payload, name=payload, before="a" * 512), Reason.CODE, payload)
        result = comment.body(PR, Review((item,) * 400))
        self.assertLess(len(result.encode()), 65_535)
        self.assertNotIn(payload, result)  # allow-text-assert: untrusted input must not escape a code span
        self.assertNotIn("<script>", result)  # allow-text-assert: no untrusted HTML
