import json
import unittest
from contextlib import redirect_stderr, redirect_stdout
from io import StringIO
from unittest.mock import patch

from tools.ci import performance
from tools.ci.visual_review.github import Document
from tools.process import ToolError
from tools.workflows import load

HEAD = "a" * 40
RUN = {"id": 42, "head_sha": HEAD, "created_at": "2026-01-01T12:00:00Z", "conclusion": "success", "run_attempt": 1}
RUNS = "actions/workflows/ci.yml/runs?event=pull_request&status=completed&per_page=100"
JOBS = "actions/runs/42/jobs?filter=all&per_page=100&page=1"
SIBLINGS = f"commits/{HEAD}/check-runs?filter=all&per_page=100&page=1"


def job(number: int, name: str, end: str, attempt: int = 1) -> Document:
    return {
        "id": number,
        "name": name,
        "conclusion": "success",
        "run_attempt": attempt,
        "started_at": "2026-01-01T12:01:00Z",
        "completed_at": f"2026-01-01T12:{end}Z",
        "app": {"id": 15368, "slug": "github-actions"},
    }


class Performance(unittest.TestCase):
    def setUp(self) -> None:
        self.gate = job(1, "CI verified", "09:00")
        self.visual = job(2, "Visual review published", "11:10")
        self.scan = job(3, "semgrep-cloud-platform/scan", "02:00") | {
            "app": {"id": 6508889, "slug": "semgrep-code-prism3d-app"},
        }
        self.attribution = job(4, "Check PR and commit attribution", "01:30")
        self.responses: dict[str, Document] = {
            RUNS: {"workflow_runs": [RUN]},
            JOBS: {"total_count": 1, "jobs": [self.gate]},
            SIBLINGS: {"total_count": 2, "check_runs": [self.scan, self.attribution]},
        }
        self.enterContext(patch.object(performance, "output", self.api))
        self.enterContext(redirect_stderr(StringIO()))

    def api(self, command: list[str]) -> str:
        match command:
            case ["gh", "api", "--method", "GET", path]:
                data = self.responses[path.removeprefix("repos/prism3d-app/prism3d/")]
                if not data:
                    raise ToolError("unavailable")
                return json.dumps(data)
            case _:
                raise AssertionError(command)

    def test_late_or_missing_visual_publication_never_extends_the_gate(self) -> None:
        (sample,) = performance.collect(1)
        self.assertEqual((sample.gate, sample.required, sample.runner_seconds), (540, 540, 480))
        self.responses[SIBLINGS] = {"total_count": 3, "check_runs": [self.visual, self.scan, self.attribution]}
        self.assertEqual(performance.collect(1)[0].required, 540)

    def test_attribution_and_semgrep_can_each_be_last(self) -> None:
        self.attribution["completed_at"] = "2026-01-01T12:12:00Z"
        self.assertEqual(performance.collect(1)[0].required, 720)
        self.scan["completed_at"] = "2026-01-01T12:13:00Z"
        self.assertEqual(performance.collect(1)[0].required, 780)

    def test_a_legacy_or_lookalike_check_cannot_replace_the_managed_scan(self) -> None:
        legacy = job(5, "semgrep/ci", "02:30")
        lookalike = job(6, "semgrep-cloud-platform/scan", "12:00")
        checks = [self.attribution, legacy, lookalike]
        self.responses[SIBLINGS] = {"total_count": 3, "check_runs": checks}
        sample = performance.collect(1)[0]
        self.assertEqual((sample.gate, sample.required), (540, None))
        self.responses[SIBLINGS] = {"total_count": 4, "check_runs": [*checks, self.scan]}
        self.assertEqual(performance.collect(1)[0].required, 540)

    def test_an_unsuccessful_managed_scan_leaves_last_required_unknown(self) -> None:
        for conclusion in ("failure", "cancelled", "skipped", None):
            with self.subTest(conclusion=conclusion), patch.dict(self.scan, conclusion=conclusion):
                sample = performance.collect(1)[0]
                self.assertEqual((sample.gate, sample.required), (540, None))

    def test_unverified_native_gate_cannot_be_replaced_by_an_advisory_check(self) -> None:
        for change in (
            {"conclusion": "cancelled"},
            {"name": "CI workload"},
            {"name": "CI passed"},
            {"completed_at": None},
        ):
            with self.subTest(change=change), patch.dict(self.gate, change):
                sample = performance.collect(1)[0]
                self.assertEqual((sample.gate, sample.required), (None, None))

    def test_incomplete_or_ambiguous_evidence_excludes_only_the_affected_measurement(self) -> None:
        with patch.dict(self.responses[SIBLINGS], total_count=5):
            sample = performance.collect(1)[0]
            self.assertEqual((sample.required, sample.runner_seconds), (None, 480))
        duplicate = self.scan | {"id": 10}
        self.responses[SIBLINGS] = {"total_count": 3, "check_runs": [self.scan, self.attribution, duplicate]}
        self.assertIsNone(performance.collect(1)[0].required)

    def test_failed_first_attempt_and_retry_spend_are_not_a_success_sample(self) -> None:
        self.responses[RUNS] = {"workflow_runs": [RUN | {"run_attempt": 2}]}
        self.responses["actions/runs/42/attempts/1"] = {"conclusion": "failure"}
        self.responses[JOBS] = {"total_count": 3, "jobs": [self.gate | {"conclusion": "failure"}]}
        self.responses[JOBS.replace("&page=1", "&page=2")] = {
            "total_count": 3,
            "jobs": [job(5, "CI verified", "03:00", 2), job(6, "lint", "02:00", 2)],
        }
        (sample,) = performance.collect(1)
        self.assertEqual((sample.first, sample.retries, sample.gate, sample.required), ("failure", 1, None, None))
        self.assertEqual((sample.runner_seconds, sample.retry_seconds), (480, 180))

    def test_failed_only_retries_do_not_charge_copied_executions_with_new_job_ids(self) -> None:
        self.responses[RUNS] = {"workflow_runs": [RUN | {"run_attempt": 3}]}
        self.responses["actions/runs/42/attempts/1"] = {"conclusion": "failure"}
        changes = job(1, "changes", "01:08") | {"runner_id": 10}
        build = job(3, "build", "02:00", 2) | {"runner_id": 20}
        jobs = [
            changes | {"id": 2, "run_attempt": 2},
            build | {"id": 4, "run_attempt": 3},
            changes,
            build,
            build | {"id": 5, "runner_id": 21},
            build
            | {"id": 6, "run_attempt": 3, "started_at": "2026-01-01T12:03:00Z", "completed_at": "2026-01-01T12:03:15Z"},
        ]
        self.responses[JOBS] = {"total_count": 6, "jobs": jobs}
        (sample,) = performance.collect(1)
        self.assertEqual((sample.runner_seconds, sample.retries, sample.retry_seconds), (8, 2, 135))

    def test_copied_only_retry_costs_zero_but_missing_retry_data_is_unknown(self) -> None:
        original = job(1, "changes", "01:08") | {"runner_id": 10}
        copied = original | {"id": 2, "run_attempt": 2}
        self.assertEqual(performance.retry_time([original], [copied]), 0)
        self.assertIsNone(performance.retry_time([original], []))
        self.assertEqual(performance.retry_time([], [copied, copied | {"id": 3}]), 16)

    def test_only_assigned_cancelled_jobs_consume_time_and_duplicate_ids_count_once(self) -> None:
        cancelled = job(7, "lint", "03:15") | {"conclusion": "cancelled", "runner_id": 23}
        self.responses[RUNS] = {"workflow_runs": [RUN | {"conclusion": "cancelled"}]}
        self.responses[JOBS] = {
            "total_count": 3,
            "jobs": [
                cancelled,
                cancelled,
                self.gate | {"conclusion": "skipped"},
                job(8, "build", "07:00") | {"conclusion": "cancelled"},
            ],
        }
        (sample,) = performance.collect(1)
        self.assertEqual((sample.first, sample.runner_seconds, sample.required), ("cancelled", 135, None))

    def test_missing_job_finish_cannot_turn_into_zero_minutes(self) -> None:
        self.gate["completed_at"] = None
        sample = performance.collect(1)[0]
        self.assertIsNone(sample.runner_seconds)
        self.assertIsNone(sample.required)

    def test_newest_distinct_runs_fill_two_bounded_windows(self) -> None:
        self.responses[RUNS] = {"workflow_runs": [RUN | {"id": 41}, RUN, RUN, RUN | {"id": 40}]}
        self.responses[JOBS.replace("/42/", "/41/")] = {}
        recent, previous = performance.collect(1)
        self.assertEqual((recent.run_id, previous.run_id, previous.runner_seconds), (42, 41, None))

    def test_nearest_rank_handles_small_and_empty_windows(self) -> None:
        self.assertEqual(performance.percentiles([9, 4, 6, 1, 7, 5, 10, 2, 8, 3]), (5, 9))
        self.assertEqual(performance.percentiles([45]), (45, 45))
        self.assertIsNone(performance.percentiles([]))

    def test_owner_scopes_ignore_composition_and_shard_fanout(self) -> None:
        web = job(5, "measured / Web (projects)", "02:00")
        service = [
            job(i, f"measured / Rust ({cell})", "02:00")
            for i, cell in enumerate(["filament-inventory", "filament-core", "prism3d-workshop"])
        ]
        self.assertEqual(performance.scope([web]), performance.Scope.WEB)
        self.assertEqual(performance.scope(service), performance.Scope.SERVICE)
        self.assertEqual(performance.scope([*service, web]), performance.Scope.BROAD)
        self.assertEqual(performance.scope([job(9, "measured / Rust (shared)", "02:00")]), performance.Scope.BROAD)

    def test_unavailable_run_list_fails_but_next_invocation_recovers(self) -> None:
        with patch.dict(self.responses, {RUNS: {}}):
            self.assertEqual(performance.main([]), 1)
        with redirect_stdout(StringIO()):
            self.assertEqual(performance.main([]), 0)

    def test_transient_gateway_failure_recovers_but_rate_limit_stops_collection(self) -> None:
        empty = json.dumps({"workflow_runs": []})
        with patch.object(performance, "output", side_effect=[ToolError("gh: Server Error (HTTP 502)"), empty]):
            self.assertEqual(performance.collect(1), [])
        with (
            patch.object(performance, "output", side_effect=[ToolError("gh: rate limit (HTTP 403)")]),
            self.assertRaises(ToolError),
        ):
            performance.collect(1)

    def test_only_manual_and_weekly_reads_are_scheduled(self) -> None:
        workflow = load(".github/workflows/ci-performance.yml")
        self.assertEqual(workflow["on"], {"workflow_dispatch": {}, "schedule": [{"cron": "23 9 * * 1"}]})
        self.assertEqual(workflow["permissions"], {"actions": "read", "checks": "read", "contents": "read"})
