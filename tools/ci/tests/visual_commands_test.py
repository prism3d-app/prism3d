"""Exercise the Actions visual plan and the handoff between the three render commands."""

import json
import os
import shutil
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

from tools.ci.changes import select
from tools.e2e.visual import SCREENS
from tools.process import ROOT, output, run
from tools.workflows import load, step

CARD = "apps/printers/web/src/elements/card/card.css"


class VisualSelection(unittest.TestCase):
    def test_actual_web_inputs_request_both_renders_and_the_report(self) -> None:
        for path in (
            CARD,
            "apps/filament/web/manifest.json",
            "host/web/workshop/entry.ts",
            "shared/web/foundation-tokens.css",
            "package.json",
            "bun.lock",
        ):
            with self.subTest(path=path):
                self.assertTrue(select(["README.md", path], {}).visual)

    def test_a_web_owner_or_browser_job_without_a_web_edit_does_not_request_a_render(self) -> None:
        for paths in (
            [],
            ["tools/ci/check_inputs.py"],
            ["apps/printers/web/src/__tests__/card.ts", "shared/web/appearance.test.ts"],
            ["host/web/env.d.ts", "apps/printers/web/README.md"],
            ["apps/printers/service/src/web/router.rs"],
            ["apps/printers/help/fleet.md", "e2e/apps/printers/visual.capture.ts"],
            ["crates/contracts/src/machines/usage_v1.rs", "site/src/pages/index.astro"],
        ):
            with self.subTest(paths=paths):
                self.assertFalse(select(paths, {}).visual)


# Only stand in for the external tools. The wrapper, git archive, staged runner and report writer are real.
PLAYWRIGHT = """#!/usr/bin/env python3
import json, os, sys
from pathlib import Path

sys.path.insert(0, "..")
from tools.e2e.visual import APP_SCREENS

value = (Path(os.environ["PRISM3D_VISUAL_HOST"]) / "fixture").read_text()
for screen in APP_SCREENS[os.environ["PRISM3D_BROWSER_APP"]]:
    out = Path(os.environ["PRISM3D_VISUAL_CAPTURES"], screen)
    out.mkdir(parents=True)
    for profile in ("desktop-light", "phone-dark"):
        record = {"card": {"properties": {"padding": value}, "sources": ["card.css"]}}
        (out / (profile + ".json")).write_text(json.dumps(record))
        (out / (profile + ".png")).write_text(value)
"""


class VisualCommands(unittest.TestCase):
    def setUp(self) -> None:
        self.root = Path(self.enterContext(TemporaryDirectory()))
        for name in (
            "tools/process.py",
            "tools/packaging/checks.py",
            "tools/e2e/visual.py",
            "tools/e2e/visual_report.py",
            "e2e/run-visual.sh",
        ):
            target = self.root / name
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / name, target)
        # The fake browser opens no ports and must not queue behind real sandboxes.
        (self.root / "tools/e2e/sandbox.py").write_text(
            "from tools.process import ROOT\nE2E = ROOT / 'e2e'\ndef take_turn(place): pass\n"
        )
        for name in ("apps/a/web/x", "apps/a/help/x", "host/web/x", "shared/web/x", "site/package.json"):
            path = self.root / name
            path.parent.mkdir(parents=True)
            path.touch()
        for name in ("package.json", "bun.lock"):
            (self.root / name).touch()
        self.fixture = self.root / "e2e/fixture"
        self.fixture.write_text("12px")
        run(["git", "init", "-q"], cwd=self.root)
        run(["git", "add", "."], cwd=self.root)
        git = ["git", "-c", "user.name=Test", "-c", "user.email=test@example.com"]
        run([*git, "commit", "--no-gpg-sign", "-qm", "Base"], cwd=self.root)
        self.sha = output(["git", "rev-parse", "HEAD"], cwd=self.root).strip()
        self.job = load(".github/workflows/ci.yml")["jobs"]["visual-report"]
        self.binary("bun", "#!/bin/sh\nexit 0\n")
        self.binary("bunx", "#!/bin/sh\nexit 0\n")
        self.binary("e2e/node_modules/.bin/playwright", PLAYWRIGHT)
        self.work = self.root / "target/visual"

    def binary(self, name: str, body: str) -> None:
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(body)
        path.chmod(0o755)

    def execute(self, stage: str, expected: int = 0) -> None:
        env = {**os.environ, "MAIN_SHA": self.sha, "PATH": f"{self.root}:{os.environ['PATH']}"}
        result = run(["bash", "-ec", stage], cwd=self.root, env=env, check=False, capture=True)
        self.assertEqual(result.returncode, expected, result.stderr)

    def test_a_changed_merge_succeeds_and_packages_only_the_review_directory(self) -> None:
        self.fixture.write_text("16px")
        self.execute(step(self.job, name="Render the tested merge and its exact first parent")["run"])
        artifact = self.job["steps"][-1]["with"]
        self.assertEqual(artifact["name"], "visual-report-${{ github.sha }}")
        folder = self.root / artifact["path"]
        self.assertEqual({p.name for p in folder.iterdir()}, {"before", "after", "report.json"})
        report = json.loads((folder / "report.json").read_text())
        self.assertEqual(report["base"], self.sha)
        self.assertEqual(len(report["changes"]), 2 * len(SCREENS))
        change = report["changes"][0]
        self.assertEqual((folder / change["before"]).read_bytes(), b"12px")
        self.assertEqual((folder / change["after"]).read_bytes(), b"16px")
        self.assertEqual(change["properties"][0]["description"], "card padding 12px → 16px")

    def test_wrong_base_and_failed_capture_block_the_report_until_recovery(self) -> None:
        self.execute("sh e2e/run-visual.sh export")
        self.execute("sh e2e/run-visual.sh base")
        receipt = self.work / "before/commit"
        receipt.write_text("wrong")
        self.execute("sh e2e/run-visual.sh report", expected=1)
        receipt.write_text(self.sha)
        self.binary("e2e/node_modules/.bin/playwright", "#!/bin/sh\nexit 2\n")
        self.execute("sh e2e/run-visual.sh report", expected=1)
        report = self.work / "report/report.json"
        self.assertFalse(report.exists())
        self.binary("e2e/node_modules/.bin/playwright", PLAYWRIGHT)
        self.execute("sh e2e/run-visual.sh report")
        self.assertEqual(json.loads(report.read_text())["changes"], [])
