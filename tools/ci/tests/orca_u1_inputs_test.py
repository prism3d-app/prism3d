import hashlib
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from tools.ci import orca_u1_inputs
from tools.process import ToolError


class StockProofInputs(unittest.TestCase):
    def test_projection_keeps_only_the_pinned_profiles_in_upstream_order(self) -> None:
        upstream = b"""{
            "version": "1",
            "machine_list": [
                {"name": "parent", "sub_path": "machine/parent.json"},
                {"name": "other", "sub_path": "machine/other.json"},
                {"name": "leaf", "sub_path": "machine/leaf.json"}
            ]
        }"""
        expected = b"""{
  "machine_list": [
    {
      "name": "parent",
      "sub_path": "machine/parent.json"
    },
    {
      "name": "leaf",
      "sub_path": "machine/leaf.json"
    }
  ],
  "version": "1"
}
"""
        files = frozenset({"Vendor/machine/parent.json", "Vendor/machine/leaf.json"})
        self.assertEqual(orca_u1_inputs.project_index("Vendor.json", upstream, files), expected)

    def test_staging_checks_the_projection_before_writing_it(self) -> None:
        upstream = b'{"machine_list":[]}'
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            pins = root / "inputs.sha256"
            pins.write_text(f"{hashlib.sha256(upstream).hexdigest()}  Snapmaker.json\n")
            with (
                patch.object(orca_u1_inputs, "PINS", pins),
                patch.object(orca_u1_inputs, "download", return_value=upstream),
                self.assertRaisesRegex(ToolError, "Unexpected upstream Orca input digest"),
            ):
                orca_u1_inputs.stage(root / "profiles")
            self.assertFalse((root / "profiles").exists())
