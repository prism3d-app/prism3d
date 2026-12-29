import os
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from tools.ci import actions, rust_shards, web_checks
from tools.ci.changes import Selection
from tools.ci.check_steps import selected_steps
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
        with patch.dict(os.environ, GITHUB_SHA=SHA, RUNNER_TEMP=str(self.root)), patch.object(web_checks, "run") as run:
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
                            f"--project={cell['engine']}",
                        )
        actions.verify(plan, jobs, self.root, SHA)
        (self.root / "browser-cad-webkit").unlink()
        with self.assertRaisesRegex(ToolError, "browser-cad-webkit"):
            actions.verify(plan, jobs, self.root, SHA)


class SharedCommands(unittest.TestCase):
    def test_only_the_printer_and_camera_cells_install_codecs(self) -> None:
        for cell in ("printers", "prism3d-devices", "prism3d-workshop", "production", ""):
            with self.subTest(cell=cell), patch.object(actions, "run") as run:
                actions.dispatch(["rust-native", cell] if cell else ["rust-native"])
                update, install = [call.args[0] for call in run.call_args_list]
                self.assertEqual(update[:2], ["sudo", "apt-get"])
                self.assertEqual(update[-1], "update")
                self.assertIn("install", install)
                self.assertIn("cmake", install)
                self.assertEqual("ffmpeg" in install, cell in {"printers", "prism3d-devices"})

    def test_native_setup_stops_on_a_failed_refresh_or_install(self) -> None:
        for failed in (1, 2):
            with self.subTest(failed=failed), patch.object(actions, "run") as run:
                run.side_effect = [None] * (failed - 1) + [ToolError("apt failed")]
                with self.assertRaises(ToolError):
                    actions.dispatch(["rust-native", "production"])
                self.assertEqual(run.call_count, failed)

    def test_actions_unittest_command_does_not_run_a_reporter(self) -> None:
        steps = selected_steps("scripts", {"python"}, False)
        self.assertEqual(steps[-1].command.split(maxsplit=4)[:4], ["python3", "-B", "-m", "unittest"])

    def test_actions_keeps_slicer_and_filament_conformance_in_chromium(self) -> None:
        with patch.object(web_checks, "run") as run:
            web_checks.browser("slicer", "chromium")
        self.assertEqual(run.call_args.args[0], ["bunx", "playwright", "test", "-c", "apps.config.ts", "--workers=2"])
        with self.assertRaises(ToolError):
            web_checks.browser("slicer", "webkit")
        with patch.object(web_checks, "run") as run:
            web_checks.browser("filament", "chromium")
        self.assertEqual(
            [item.args[0][4:] for item in run.call_args_list[-2:]],
            [
                ["bare-host.filament.config.ts", "--workers=2"],
                ["contracts.config.ts", "--workers=2", "--project=filament-*"],
            ],
        )

    def test_contribution_checks_use_the_owner_or_the_settings_stand_in(self) -> None:
        for app, project in (
            ("settings", "*-settings-stand-in"),
            ("printers", "printers-*"),
            ("projects", "projects-*"),
        ):
            with self.subTest(app=app), patch.object(web_checks, "run") as run:
                web_checks.browser(app, "chromium")
                self.assertEqual(run.call_args_list[0].args[0], ["bun", "run", "--cwd", f"apps/{app}/web", "build"])
                self.assertEqual(
                    run.call_args.args[0][-3:], ["contracts.config.ts", "--workers=2", f"--project={project}"]
                )

    def test_production_builds_the_bare_host_before_playwright(self) -> None:
        with patch.object(web_checks, "run") as run:
            web_checks.browser("production", "chromium")
        self.assertEqual(run.call_args_list[1].kwargs["env"]["PRISM3D_BARE_APP"], "production")
        self.assertEqual(run.call_args.args[0][1], "playwright")

    def test_release_coverage_runs_on_both_events_but_artifact_checks_only_on_prs(self) -> None:
        for main in (True, False):
            with self.subTest(main=main), patch.object(web_checks, "run") as run:
                web_checks.release(Selection(composed=("sqlite",)), Path("inputs"), main=main)
                commands = [item.args[0] for item in run.call_args_list]
                self.assertEqual(commands[0][-2:], ["release", Path("inputs/release")])
                self.assertEqual(len(commands), 1 if main else 6)
                if not main:
                    self.assertEqual(commands[-2], ["bun", "run", "test:release-artifacts"])
                    self.assertEqual(commands[-1][-1], "tools.ci.lit_build")

    def test_wasm_test_build_requires_successful_sysroot_installation(self) -> None:
        with (
            patch.dict(os.environ, GITHUB_EVENT_NAME="pull_request", RUNNER_TEMP="temp"),
            patch.object(rust_shards, "test") as native,
            patch.object(actions, "run") as run,
        ):
            run.side_effect = ToolError("missing sysroot")
            with self.assertRaises(ToolError):
                actions.rust_test("slicer-engine")
            native.assert_not_called()
            run.side_effect = None
            actions.rust_test("slicer-engine")
            self.assertEqual(run.call_args_list[-2].args[0], ["rustup", "target", "add", "wasm32-unknown-unknown"])
            self.assertEqual(run.call_args.args[0][-3:], ["--tests", "--target", "wasm32-unknown-unknown"])
            native.assert_called_once()
