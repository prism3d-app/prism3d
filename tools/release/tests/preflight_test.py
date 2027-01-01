"""Exercise the pre-tag checks without using release credentials or a registry."""

import json
import unittest
from contextlib import redirect_stderr
from dataclasses import replace
from io import StringIO
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any
from unittest.mock import patch

from tools import process
from tools.process import ToolError
from tools.release import ghcr, manifest, package_alpha, plan, preflight
from tools.release.tests.plan_test import HEAD, PREVIOUS, REQUEST, STANDALONE, TAGS
from tools.workflows import load


def config(**values: str) -> dict[str, Any]:
    return {"total_count": len(values), "variables": [{"name": name, "value": value} for name, value in values.items()]}


class Configuration(unittest.TestCase):
    def setUp(self) -> None:
        self.data = {
            "actions/variables?per_page=100": config(GHCR_PUBLISH="true", SITE_PUBLISH="true"),
            "immutable-releases": {"enabled": True},
            preflight.SITE: {
                "deployment_branch_policy": {"custom_branch_policies": True},
                "protection_rules": [{"type": "required_reviewers", "reviewers": [{"type": "User"}]}],
            },
            f"{preflight.SITE}/deployment-branch-policies?per_page=100": {
                "total_count": 1,
                "branch_policies": [{"type": "tag", "name": "v*"}],
            },
            f"{preflight.SITE}/variables?per_page=100": config(
                CLOUDFLARE_ACCOUNT_ID="a" * 32, PAGES_PROJECT="prism3d-live"
            ),
            f"{preflight.SITE}/secrets/CLOUDFLARE_API_TOKEN": {"name": "CLOUDFLARE_API_TOKEN"},
        }
        self.read = self.enterContext(patch.object(preflight, "metadata", side_effect=self.data.__getitem__))

    def test_enabled_site_checks_the_real_caller_and_protected_environment(self) -> None:
        preflight.check_settings()
        self.assertCountEqual([call.args[0] for call in self.read.call_args_list], self.data)

    def test_pages_can_also_admit_only_the_main_branch_for_site_corrections(self) -> None:
        path = f"{preflight.SITE}/deployment-branch-policies?per_page=100"
        policies = [{"type": "tag", "name": "v*"}, {"type": "branch", "name": "main"}]
        self.data[path] = {"total_count": 2, "branch_policies": policies}
        preflight.check_site_protection()
        for invalid in ({"type": "branch", "name": "*"}, {"type": "tag", "name": "main"}):
            with self.subTest(policy=invalid):
                policies[1] = invalid
                with self.assertRaises(ToolError):
                    preflight.check_site_protection()

    def test_disabled_site_does_not_require_pages_access(self) -> None:
        self.data["actions/variables?per_page=100"] = config(GHCR_PUBLISH="true")
        preflight.check_settings()
        self.assertEqual(self.read.call_count, 2)

    def test_absent_secret_mapping_fails_even_if_the_environment_secret_exists(self) -> None:
        caller = load(".github/workflows/publish.yml")
        del caller["jobs"]["site"]["secrets"]
        with (
            patch.object(preflight, "load", side_effect=[caller, load(".github/workflows/site.yml")]),
            self.assertRaises(ToolError),
        ):
            preflight.check_settings()

    def test_invalid_release_and_pages_settings_refuse_preflight(self) -> None:
        for path, replacement in (
            ("actions/variables?per_page=100", config()),
            (
                "actions/variables?per_page=100",
                config(GHCR_PUBLISH="true", SITE_PUBLISH="true", PRISM3D_SITE_STAGE="beta"),
            ),
            ("immutable-releases", {"enabled": False}),
            (preflight.SITE, {"deployment_branch_policy": None}),
            (preflight.SITE, {"deployment_branch_policy": {"custom_branch_policies": True}, "protection_rules": []}),
            (
                f"{preflight.SITE}/deployment-branch-policies?per_page=100",
                {"total_count": 1, "branch_policies": [{"type": "branch", "name": "main"}]},
            ),
            (
                f"{preflight.SITE}/variables?per_page=100",
                config(CLOUDFLARE_ACCOUNT_ID="a" * 32, PAGES_PROJECT="preview"),
            ),
            (f"{preflight.SITE}/variables?per_page=100", config(PAGES_PROJECT="prism3d-live")),
            (f"{preflight.SITE}/secrets/CLOUDFLARE_API_TOKEN", {}),
        ):
            with self.subTest(path=path), patch.dict(self.data, {path: replacement}), self.assertRaises(ToolError):
                preflight.check_settings()


class Preflight(unittest.TestCase):
    def setUp(self) -> None:
        self.root = Path(self.enterContext(TemporaryDirectory()))
        self.path = self.root / "plan.json"
        request = replace(REQUEST, notes=STANDALONE)
        self.plan = plan.generate(request, HEAD, TAGS, PREVIOUS, {}, lambda *_: ["compose.filament.yaml"])
        self.path.write_text(manifest.encoded(self.plan.review))
        self.enterContext(patch.object(ghcr, "write", side_effect=AssertionError("Unexpected publication")))

    def test_only_read_only_metadata_requests_and_no_secret_values_in_errors(self) -> None:
        with (
            patch.object(process, "output", side_effect=ToolError("private details")) as read,
            self.assertRaises(ToolError) as error,
        ):
            preflight.metadata("immutable-releases")
        read.assert_called_once_with(["gh", "api", "--method", "GET", f"repos/{ghcr.REPOSITORY}/immutable-releases"])
        self.assertNotIn("private details", str(error.exception))

    def test_missing_or_moved_tags_are_not_an_available_version(self) -> None:
        first, second = "a\trefs/tags/v1", "b\trefs/tags/v2"
        local = f"{first}\n{second}\n"
        with patch.object(process, "output", side_effect=[local, f"{second}\n{first}\n"]):
            preflight.check_tags()
        for remote in (first, "b\trefs/tags/v1\na\trefs/tags/v2", local + "c\trefs/tags/v3"):
            with patch.object(process, "output", side_effect=[local, remote]), self.assertRaises(ToolError):
                preflight.check_tags()

    def test_saved_plan_must_still_match_before_staging(self) -> None:
        with (
            patch.object(plan, "reviewed_source", return_value=HEAD),
            patch.object(preflight, "check_tags"),
            patch.object(plan, "candidate", return_value=self.plan) as compute,
            patch.object(preflight, "check_settings"),
            patch.object(preflight, "check_packages") as stage,
        ):
            self.assertEqual(preflight.main(["--github", str(self.path)]), 0)
            self.assertIsNone(compute.call_args.kwargs["pushed"])
            stage.assert_called_once_with(self.plan)
            self.path.write_text(manifest.encoded({**self.plan.review, "sha": "b" * 40}))
            with redirect_stderr(StringIO()):
                self.assertEqual(preflight.main(["--github", str(self.path)]), 1)
            stage.assert_called_once()

    def test_only_selected_packages_are_staged_and_both_bake_checks_have_no_image_exporter(self) -> None:
        with (
            patch.object(package_alpha, "package") as stage,
            patch.object(manifest, "staged_downloads") as verify,
            patch.object(process, "run") as run,
        ):
            preflight.check_packages(self.plan)
        version, directory = stage.call_args.args
        self.assertEqual(stage.call_args.kwargs["units"], {"filament"})
        verify.assert_called_once_with(version, self.plan.units, Path(directory))
        self.assertFalse(Path(directory).exists())
        platforms = []
        for call in run.call_args_list:
            self.assertEqual(call.args[0], ["docker", "buildx", "bake", "--check", "-f", "-"])
            targets = json.loads(call.kwargs["stdin"])["target"]
            self.assertEqual(set(targets), {"filament"})
            self.assertEqual(targets["filament"]["output"], ["type=cacheonly"])
            platforms.extend(targets["filament"]["platforms"])
        self.assertCountEqual(platforms, ["linux/amd64", "linux/arm64"])

    def test_broken_downloads_block_bake_and_remove_the_temporary_directory(self) -> None:
        with patch.object(package_alpha, "package") as stage, patch.object(process, "run") as run:
            with self.assertRaises(manifest.EvidenceError):
                preflight.check_packages(self.plan)
            run.assert_not_called()
            self.assertFalse(Path(stage.call_args.args[1]).exists())
