import unittest
from contextlib import chdir, redirect_stdout
from io import StringIO
from pathlib import Path
from tempfile import TemporaryDirectory

from tools.ci.local_plan import local_paths, preview
from tools.process import run


class LocalPaths(unittest.TestCase):
    def test_preview_lists_the_jobs_required_by_the_actions_gate(self) -> None:
        for path, expected in (
            ("LICENSE", "changes"),
            ("docs/development/ci.md", "changes"),
            ("apps/printers/service/tests/prefs.rs", "changes, tooling, rust-checks, measured, coverage"),
        ):
            with self.subTest(path=path), redirect_stdout(StringIO()) as printed:
                preview([path])
                self.assertEqual(printed.getvalue().splitlines()[-1], f"Required jobs: {expected}")

    def test_full_branch_and_working_tree_keep_both_rename_paths_but_not_ignored_files(self) -> None:
        with TemporaryDirectory() as directory, chdir(directory):
            run(["git", "init", "-q", "-b", "main"])
            run(["git", "config", "user.email", "test@example.com"])
            run(["git", "config", "user.name", "Test"])
            Path(".gitignore").write_text("ignored\n")
            Path("old").write_text("old")
            Path("edited").write_text("original")
            run(["git", "add", "."])
            run(["git", "commit", "-qm", "Base", "--no-gpg-sign"])
            run(["git", "update-ref", "refs/remotes/origin/main", "HEAD"])
            self.assertEqual(local_paths(), [])
            run(["git", "mv", "old", "renamed"])
            run(["git", "commit", "-qm", "Rename", "--no-gpg-sign"])
            Path("staged").touch()
            run(["git", "add", "staged"])
            Path("edited").write_text("changed")
            Path("not tracked").touch()
            Path("ignored").touch()
            self.assertEqual(local_paths(), ["edited", "not tracked", "old", "renamed", "staged"])
