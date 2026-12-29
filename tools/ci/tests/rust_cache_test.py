import json
import os
import unittest
from datetime import UTC, datetime, timedelta
from unittest.mock import patch

from tools.ci import REPOSITORY, rust_cache
from tools.ci.tests.site_workflow_test import selected
from tools.process import ToolError
from tools.workflows import load

NOW = datetime(2026, 12, 29, 12, tzinfo=UTC)
TRUSTED = {
    "GITHUB_REPOSITORY": REPOSITORY,
    "GITHUB_REF": "refs/heads/main",
    "GITHUB_EVENT_NAME": "schedule",
    "PRUNE_RUST_CACHES": "true",
}


def entry(number: int) -> rust_cache.Cache:
    created = (NOW - timedelta(days=10 - number)).isoformat()
    return {
        "id": number,
        "ref": "refs/heads/main",
        "key": f"v0-rust-rust-coverage-Linux-x64-dedfaaa3-{number:08x}",
        "created_at": created,
        "last_accessed_at": created,
        "size_in_bytes": 920480604,
    }


class RustCache(unittest.TestCase):
    def test_only_idle_main_snapshots_beyond_the_latest_two_are_eligible(self) -> None:
        recent = entry(1)
        recent["last_accessed_at"] = (NOW - timedelta(hours=5)).isoformat()
        rows = [
            entry(4),
            recent,
            entry(3),
            entry(2),
            entry(5) | {"ref": "refs/pull/17/merge"},
            entry(6) | {"key": "index-e2e-workshop-payload"},
            entry(7) | {"key": entry(7)["key"] + "-extra"},
        ]
        pages = [{"total_count": len(rows), "actions_caches": page} for page in (rows[:3], rows[3:])]
        with patch.object(rust_cache, "output", return_value=json.dumps(pages)):
            snapshots = rust_cache.snapshots()
        self.assertCountEqual([item.id for item in snapshots], [1, 2, 3, 4])
        self.assertEqual([item.id for item in rust_cache.retired(snapshots, NOW)], [2])
        self.assertEqual(rust_cache.retired(snapshots[:2], NOW), [])

    def test_incomplete_or_duplicate_inventory_cannot_delete(self) -> None:
        for rows in ([entry(1)], [entry(1), entry(1)]):
            data = json.dumps([{"total_count": 2, "actions_caches": rows}])
            with (
                patch.dict(os.environ, TRUSTED),
                patch.object(rust_cache, "output", return_value=data),
                patch.object(rust_cache, "run") as delete,
                self.assertRaises(ToolError),
            ):
                rust_cache.maintain(apply=True)
            delete.assert_not_called()

    def test_only_an_explicit_trusted_apply_deletes_by_numeric_id(self) -> None:
        old = NOW - timedelta(days=1)
        snapshots = [rust_cache.Snapshot(i, entry(i)["key"], old, old, 100) for i in (1, 2, 3)]
        with (
            patch.object(rust_cache, "snapshots", return_value=snapshots),
            patch.object(rust_cache, "run") as delete,
            patch.object(rust_cache, "datetime") as clock,
            patch.dict(os.environ, TRUSTED),
        ):
            clock.now.return_value = NOW
            self.assertEqual(rust_cache.main([]), 0)
            self.assertEqual(rust_cache.main(["--unknown"]), 2)
            for key, value in (
                ("GITHUB_REPOSITORY", "fork/prism3d"),
                ("GITHUB_REF", "refs/pull/17/merge"),
                ("GITHUB_EVENT_NAME", "pull_request"),
                ("PRUNE_RUST_CACHES", "false"),
            ):
                with patch.dict(os.environ, {key: value}):
                    self.assertEqual(rust_cache.main(["--apply"]), 1)
            delete.assert_not_called()
            self.assertEqual(rust_cache.main(["--apply"]), 0)
            delete.assert_called_once_with(["gh", "api", "--method", "DELETE", f"{rust_cache.ENDPOINT}/1"])

    def test_only_an_opted_in_main_workflow_can_request_cache_writes(self) -> None:
        workflow = load(".github/workflows/rust-cache.yml")
        self.assertEqual(set(workflow["on"]), {"schedule", "workflow_dispatch"})
        self.assertEqual(workflow["permissions"], {})
        job = workflow["jobs"]["prune"]
        self.assertEqual(job["permissions"], {"contents": "read", "actions": "write"})
        context = {"github.repository": REPOSITORY, "github.ref": rust_cache.MAIN, "vars.PRUNE_RUST_CACHES": "true"}
        self.assertTrue(selected(job["if"], context))
        for field in context:
            self.assertFalse(selected(job["if"], context | {field: ""}))
