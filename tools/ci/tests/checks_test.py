"""Exercise selected tooling jobs without a hosted runner."""

import os
import shutil
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from tools.ci.changes import Selection, select
from tools.ci.check_inputs import CHECKS
from tools.ci.check_steps import JOBS, selected_steps
from tools.ci.checks import run_job
from tools.process import ROOT, ToolError, run


class CheckTasks(unittest.TestCase):
    def test_docs_and_migrations_run_without_a_tool_job(self) -> None:
        for path, check in (
            ("docs/overview.md", "docs"),
            ("apps/printers/service/migrations/sqlite/0123_example.sql", "migrations"),
        ):
            plan = select([path], {})
            self.assertIn(check, plan.checks)
            self.assertFalse(plan.tool_jobs)

    def test_every_tool_check_selects_one_job_with_runnable_commands(self) -> None:
        tool_checks = CHECKS - {"migrations", "docs", "screenshots"}
        self.assertCountEqual([check for job in JOBS.values() for check in job], tool_checks)
        for check in tool_checks:
            with self.subTest(check=check):
                (job,) = Selection(checks=frozenset({check})).tool_jobs
                for step in selected_steps(job, {check}, web=False):
                    run(["bash", "-n", "-c", step.command], cwd=ROOT / step.directory)

    def test_discovery_selects_packaging_without_building_a_workshop(self) -> None:
        for path in ("deploy/compose/discovery.Caddyfile", "deploy/compose/discovery.yaml", "e2e/discovery.browser.ts"):
            with self.subTest(path=path):
                plan = select([path], {})
                self.assertEqual(plan.sandboxes, [])
                self.assertFalse(plan.service or plan.web or plan.browser or plan.visual)
                self.assertIn("package", plan.tool_jobs)

    def test_missing_unrecognized_or_mismatched_selection_cannot_pass(self) -> None:
        for env in ({}, {"CHECKS": '["python", "unknown"]'}, {"CHECKS": '["workflows"]'}):
            with self.subTest(env=env), patch.dict(os.environ, env, clear=True), self.assertRaises(ToolError):
                run_job("scripts")


# Only the entry point and web path selector run real Python. The restricted
# PATH ensures a test cannot run Docker or install packages.
STAND_IN = """#!/bin/sh
if [ "$2" = tools.ci.web_lint ]; then
    exec "$PYTHON" "$@"
fi
{ printf '%s' "$PWD"; printf '\\t%s' "${0##*/}" "$@"; printf '\\n'; } >> "$LOG"
test "${0##*/}" != "$FAIL"
"""


class CheckExecution(unittest.TestCase):
    def execute(self, job: str, *paths: str, fail: str = "") -> list[tuple[str, ...]]:
        plan = select(paths, {})
        self.assertIn(job, plan.tool_jobs)
        outputs = plan.outputs()
        with TemporaryDirectory() as directory:
            root = Path(directory)
            bash = shutil.which("bash")
            if bash is None:
                self.fail("missing bash")
            (root / "bash").symlink_to(bash)
            for tool in ("sudo", "pipx", "bun", "bunx", "python3", "docker", "curl", "sha256sum", "tar"):
                (root / tool).write_text(STAND_IN)
                (root / tool).chmod(0o755)
            log = root / "commands"
            env = {
                **os.environ,
                "CHECKS": outputs["checks"],
                "WEB_OWNERS": outputs["web-owners"],
                "PATH": directory,
                "PYTHON": sys.executable,
                "LOG": str(log),
                "FAIL": fail,
            }
            result = run(
                [sys.executable, "-B", "-m", "tools.ci.checks", job], env=env, cwd=ROOT, check=False, capture=True
            )
            self.assertEqual(result.returncode, 1 if fail else 0, result.stderr)
            return [tuple(line.split("\t")) for line in log.read_text().splitlines()]

    def test_discovery_packaging_runs_the_isolated_sandbox(self) -> None:
        self.assertEqual(
            self.execute("package", "deploy/compose/discovery.yaml"),
            [(str(ROOT), "python3", "-B", "-m", "tools.e2e.sandbox", "discovery")],
        )

    def test_a_change_to_the_generated_token_document_runs_only_the_token_check(self) -> None:
        path = "docs/design/tokens.md"
        self.assertEqual(self.execute("scripts", path), [(str(ROOT), "python3", "-m", "tools.design.tokens", "check")])
        self.assertEqual(len(self.execute("scripts", path, fail="python3")), 1)

    def test_component_budget_compares_to_the_tested_merges_first_parent(self) -> None:
        self.assertEqual(
            self.execute("scripts", "e2e/apps/figma/ratchet.txt"),
            [(str(ROOT), "python3", "-m", "tools.design.components", "check", "--base", "HEAD^1")],
        )

    def test_owner_lint_needs_bun_but_no_second_workspace_install(self) -> None:
        self.assertEqual(
            self.execute("lint", "apps/printers/web/src/page.ts"),
            [(str(ROOT), "bunx", "--no-install", "biome", "ci", "--error-on-warnings", "apps/printers/web")],
        )

    def test_mixed_lint_runs_actionlint_then_biome_once_before_tests(self) -> None:
        paths = [".github/workflows/site.yml", "apps/printers/web/src/page.ts", "site/src/page.ts"]
        commands = self.execute("lint", *paths)
        self.assertEqual([command[1] for command in commands], ["docker", "bunx", "bun", "bun", "bun"])
        self.assertEqual(commands[1][-2:], ("apps/printers/web", "site"))
        self.assertEqual(self.execute("lint", *paths, fail="docker"), commands[:1])

    def test_site_only_pr_checks_types_builds_then_tests_static_output(self) -> None:
        path = "site/src/pages/index.astro"
        commands = [command[1:] for command in self.execute("lint", path)]
        self.assertEqual(commands[0], ("bunx", "--no-install", "biome", "ci", "--error-on-warnings", "site"))
        self.assertEqual(
            commands[1:],
            [("bun", "run", "check:site"), ("bun", "run", "build:site"), ("bun", "test", "site/__tests__")],
        )
        self.assertEqual(self.execute("lint", path, fail="bun")[-1][1:], ("bun", "run", "check:site"))

    def test_browser_tooling_type_checks_in_e2e_after_its_own_install(self) -> None:
        self.assertEqual(
            self.execute("lint", "e2e/apps/spec.ts"),
            [
                (str(ROOT), "bunx", "--no-install", "biome", "ci", "--error-on-warnings", "e2e"),
                (str(ROOT), "bun", "test", "e2e/benchmarks", "e2e/apps/__tests__"),
                (str(ROOT / "e2e"), "bun", "install", "--frozen-lockfile"),
                (str(ROOT / "e2e"), "bunx", "tsc", "--noEmit", "-p", "."),
            ],
        )

    def test_python_installs_pipx_and_stops_on_a_lint_failure(self) -> None:
        path = "tools/ci/checks.py"
        failed = self.execute("scripts", path, fail="pipx")
        self.assertEqual(failed[1][1:], ("sudo", "apt-get", "install", "-y", "--no-install-recommends", "pipx"))
        self.assertIn(("tar", "-xzf", "helm-v3.19.4-linux-amd64.tar.gz", "linux-amd64/helm"), [c[1:] for c in failed])
        self.assertEqual(failed[-1][1], "pipx")
        self.assertEqual(
            self.execute("scripts", path)[-1],
            (str(ROOT), "python3", "-B", "-m", "unittest", "discover", "-s", "tools", "-t", ".", "-p", "*_test.py"),
        )

    def test_source_ratchet_does_not_need_the_python_test_dependencies(self) -> None:
        self.assertEqual(
            self.execute("scripts", "apps/printers/web/src/page.ts"),
            [(str(ROOT), "python3", "-m", "tools.ci.ratchet", "source")],
        )

    def test_only_chart_checks_download_helm_and_a_bad_checksum_blocks_extraction(self) -> None:
        chart = "deploy/compose/filament.settings.yaml"
        self.assertEqual([cmd[1] for cmd in self.execute("package", chart, fail="sha256sum")], ["curl", "sha256sum"])
        self.assertEqual(self.execute("package", chart)[-1], (str(ROOT), "python3", "-m", "tools.packaging.filament"))
        self.assertEqual(
            self.execute("package", "docker/filament-catalog.Dockerfile"),
            [(str(ROOT), "python3", "-m", "tools.packaging.catalog_override")],
        )
