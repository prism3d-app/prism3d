import os
import unittest
from pathlib import Path
from subprocess import CompletedProcess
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

    def test_visual_report_must_pass_when_selected_without_a_publication_receipt(self) -> None:
        jobs = SKIPPED | {"changes": "success", "visual-report": "success"}
        actions.verify(Selection(visual=True), jobs, self.root / "missing", SHA)
        for state in ("failure", "cancelled", "skipped", "missing"):
            with self.subTest(state=state), self.assertRaisesRegex(ToolError, "visual-report: expected success"):
                actions.verify(Selection(visual=True), jobs | {"visual-report": state}, self.root, SHA)
        with self.assertRaisesRegex(ToolError, "visual-report: expected skipped"):
            actions.verify(Selection(), jobs, self.root, SHA)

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


class NativePackages(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = Path(self.enterContext(TemporaryDirectory()))
        self.enterContext(patch.dict(os.environ, RUNNER_TEMP=str(self.temp)))
        self.enterContext(patch("tools.process.subprocess.run", side_effect=self.execute))

    def native(self, statuses: list[int], cell: str = "") -> None:
        self.commands: list[list[str]] = []
        self.statuses = iter(statuses)
        self.sources: dict[Path, str] = {}
        actions.dispatch(["rust-native", cell] if cell else ["rust-native"])

    def execute(self, command: list[str], **_kwargs: object) -> CompletedProcess[str]:
        self.commands.append(command)
        for arg in command:
            if arg.startswith("Dir::Etc::sourcelist="):
                path = Path(arg.split("=", 1)[1])
                self.sources[path] = path.read_text()
        return CompletedProcess(command, next(self.statuses, 0))

    def test_only_the_printer_and_camera_cells_install_codecs(self) -> None:
        for cell in ("printers", "prism3d-devices", "prism3d-workshop", "production", ""):
            with self.subTest(cell=cell):
                self.native([], cell)
                update, download, install = self.commands
                self.assertEqual(update[:5], ["sudo", "timeout", "--kill-after=5s", "45s", "apt-get"])
                self.assertEqual(update[-2:], ["update", "--error-on=any"])
                self.assertEqual(download[:5], ["sudo", "timeout", "--kill-after=5s", "60s", "apt-get"])
                packages = ["build-essential", "pkg-config", "libssl-dev", "libseccomp-dev", "cmake"]
                if cell in {"printers", "prism3d-devices"}:
                    packages.append("ffmpeg")
                args = ["-y", "--no-install-recommends", *packages]
                self.assertEqual(download[download.index("install") :], ["install", "--download-only", *args])
                self.assertEqual(install, ["sudo", "apt-get", "install", "--no-download", *args])
                self.assertFalse(self.sources)

    def test_failed_update_or_timed_out_download_refetches_from_signed_ubuntu_archive(self) -> None:
        for primary in ([100], [0, 124]):
            with self.subTest(primary=primary):
                self.native(primary, "printers")
                update, download, install = self.commands[len(primary) :]
                (source,) = self.sources
                self.assertTrue(source.is_relative_to(self.temp))
                self.assertFalse(source.exists())
                self.assertEqual(source.suffix, ".sources")
                self.assertEqual(
                    dict(line.split(": ", 1) for line in self.sources[source].splitlines()),
                    {
                        "Types": "deb",
                        "URIs": "https://archive.ubuntu.com/ubuntu/",
                        "Suites": "noble noble-updates noble-security",
                        "Components": "main universe",
                        "Signed-By": "/usr/share/keyrings/ubuntu-archive-keyring.gpg",
                    },
                )
                for command in (update, download, install):
                    self.assertIn(f"Dir::Etc::sourcelist={source}", command)
                    self.assertIn("Dir::Etc::sourceparts=-", command)
                self.assertEqual(update[:5], self.commands[0][:5])
                self.assertEqual(update[-2:], ["update", "--error-on=any"])
                self.assertEqual(download[:5], ["sudo", "timeout", "--kill-after=5s", "60s", "apt-get"])
                self.assertIn("--download-only", download)
                self.assertIn("--no-download", install)
                self.assertEqual(download[-1], "ffmpeg")
                self.assertEqual(install[-1], "ffmpeg")

    def test_second_fetch_failure_never_installs_or_retries(self) -> None:
        for statuses in ([124, 100], [0, 100, 0, 124]):
            with self.subTest(statuses=statuses):
                with self.assertRaises(ToolError):
                    self.native(statuses)
                self.assertEqual(len(self.commands), len(statuses))
                self.assertTrue(all("update" in cmd or "--download-only" in cmd for cmd in self.commands))
                self.assertEqual(list(self.temp.iterdir()), [])

    def test_install_failure_is_final_on_either_source(self) -> None:
        for statuses in ([0, 0, 100], [100, 0, 0, 100]):
            with self.subTest(statuses=statuses):
                with self.assertRaises(ToolError):
                    self.native(statuses)
                self.assertEqual(len(self.commands), len(statuses))
                self.assertIn("--no-download", self.commands[-1])
                self.assertEqual(list(self.temp.iterdir()), [])


class SharedCommands(unittest.TestCase):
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
