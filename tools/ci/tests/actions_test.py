import os
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from tools.ci import actions
from tools.ci.changes import Selection
from tools.ci.check_steps import selected_steps
from tools.ci.rwx_browser import app_commands
from tools.e2e import images
from tools.process import ToolError

SHA = "a" * 40
SKIPPED = dict.fromkeys(
    ["tooling", "rust-checks", "measured", "coverage", "app-browser", *images.jobs([]), "visual-report"],
    "skipped",
)


class Gate(unittest.TestCase):
    def setUp(self) -> None:
        self.root = Path(self.enterContext(TemporaryDirectory()))

    def test_docs_only_passes_only_with_selection_and_intentional_skips(self) -> None:
        jobs = SKIPPED | {"changes": "success"}
        actions.verify(Selection(checks=frozenset({"docs"})), jobs, self.root / "missing", SHA)
        del jobs["coverage"]
        with self.assertRaisesRegex(ToolError, "coverage: expected skipped, got missing"):
            actions.verify(Selection(), jobs, self.root, SHA)

    def test_selected_job_does_not_accept_failure_cancellation_or_skip(self) -> None:
        plan = Selection(web=frozenset({"settings"}))
        jobs = SKIPPED | {"changes": "success", "tooling": "success", "measured": "success", "coverage": "success"}
        actions.verify(plan, jobs, self.root, SHA)
        for state in ("failure", "cancelled", "skipped"):
            with self.subTest(state=state), self.assertRaisesRegex(ToolError, "coverage: expected success"):
                actions.verify(plan, jobs | {"coverage": state}, self.root, SHA)

    def test_both_workshop_engines_and_browser_need_receipts_for_the_tested_merge(self) -> None:
        plan = Selection(composed=("sqlite", "postgres"), browser=frozenset({"printers"}))
        jobs = SKIPPED | dict.fromkeys(
            [
                "changes",
                "build-web",
                "build-workshop",
                "build-projects",
                "image-workshop",
                "image-projects",
                "e2e-composed",
                "app-browser",
            ],
            "success",
        )
        for name in ("composed-sqlite", "screenshots", "browser-printers"):
            (self.root / name).write_text(SHA + "\n")
        with self.assertRaisesRegex(ToolError, "composed-postgres"):
            actions.verify(plan, jobs, self.root, SHA)
        peer = self.root / "composed-postgres"
        peer.write_text("b" * 40 + "\n")
        with self.assertRaisesRegex(ToolError, "receipt for"):
            actions.verify(plan, jobs, self.root, SHA)
        peer.write_text(SHA + "\n")
        actions.verify(plan, jobs, self.root, SHA)
        for job in ("build-web", "build-projects", "image-workshop", "e2e-composed"):
            for state in ("failure", "cancelled", "skipped"):
                with self.subTest(job=job, state=state), self.assertRaisesRegex(ToolError, job):
                    actions.verify(plan, jobs | {job: state}, self.root, SHA)

    def test_every_cad_engine_needs_its_own_successful_receipt(self) -> None:
        plan = Selection(browser=frozenset({"cad", "slicer"}))
        jobs = SKIPPED | {"changes": "success", "app-browser": "success"}
        cells = actions.browser_cells(plan)
        self.assertCountEqual([c["name"] for c in cells], ["cad-chromium", "cad-firefox", "cad-webkit", "slicer"])
        with patch.dict(os.environ, GITHUB_SHA=SHA, RUNNER_TEMP=str(self.root)), patch.object(actions, "run") as run:
            for cell in cells:
                with patch.dict(os.environ, PRISM3D_BROWSER_APP=cell["app"], CI_BROWSER_ENGINE=cell["engine"]):
                    if cell["name"] == "cad-webkit":
                        run.side_effect = ToolError("browser failed")
                        with self.assertRaisesRegex(ToolError, "browser failed"):
                            actions.dispatch(["browser"])
                        self.assertFalse((self.root / "browser-cad-webkit").exists())
                        run.side_effect = None
                    actions.dispatch(["browser"])
                    if cell["app"] == "cad":
                        self.assertEqual(
                            run.call_args.args[0][-1],
                            "(cd e2e && bunx playwright test -c apps.config.ts --workers=2 "
                            f"--project={cell['engine']})",
                        )
        actions.verify(plan, jobs, self.root, SHA)
        (self.root / "browser-cad-webkit").unlink()
        with self.assertRaisesRegex(ToolError, "browser-cad-webkit"):
            actions.verify(plan, jobs, self.root, SHA)


class SharedCommands(unittest.TestCase):
    def test_actions_unittest_command_does_not_run_a_reporter(self) -> None:
        steps = selected_steps("scripts", {"python"}, False, captain=False)
        self.assertEqual(steps[-1].command.split(maxsplit=4)[:4], ["python3", "-B", "-m", "unittest"])

    def test_actions_keeps_slicer_and_filament_conformance_in_chromium(self) -> None:
        self.assertEqual(
            app_commands("slicer", captain=False, engine="chromium")[-1],
            "(cd e2e && bunx playwright test -c apps.config.ts --workers=2)",
        )
        with self.assertRaises(ToolError):
            app_commands("slicer", captain=False, engine="webkit")
        self.assertEqual(
            app_commands("filament", captain=False)[-2:],
            [
                "(cd e2e && bunx playwright test -c bare-host.filament.config.ts --workers=2)",
                "(cd e2e && bunx playwright test -c contracts.config.ts --workers=2 '--project=filament-*')",
            ],
        )
