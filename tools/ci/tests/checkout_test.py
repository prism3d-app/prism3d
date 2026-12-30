import unittest
from pathlib import Path
from shutil import copy
from tempfile import TemporaryDirectory

from tools.process import ROOT, run


class Checkout(unittest.TestCase):
    def test_cloud_setup_succeeds_without_a_toolchain(self) -> None:
        with TemporaryDirectory() as empty:
            run([ROOT / ".agents/setup"], cwd=ROOT, env={"HOME": empty, "PATH": empty}, capture=True)

    def test_cloud_setup_only_warns_when_installing_tools_fails(self) -> None:
        with TemporaryDirectory() as directory:
            setup = Path(directory) / "setup"
            installer = Path(directory) / "cloud-tools.sh"
            copy(ROOT / ".agents/setup", setup)
            installer.write_text("#!/bin/sh\nexit 1\n")
            installer.chmod(0o755)
            run([setup], cwd=Path(directory), env={"PATH": directory}, capture=True)
