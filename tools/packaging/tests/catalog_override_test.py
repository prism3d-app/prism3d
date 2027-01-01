import unittest

from tools.packaging.catalog_override import pinned_reference, refused_by_name
from tools.process import ToolError

OTHER = "ghcr.io/example/filament-catalog:4"


class CatalogOverride(unittest.TestCase):
    def test_the_pinned_catalog_is_the_from_line_without_its_digest(self) -> None:
        pin = "# The catalog this image bundles.\nFROM ghcr.io/example/filament-catalog:19@sha256:0123abcd\n"
        self.assertEqual(pinned_reference(pin), "ghcr.io/example/filament-catalog:19")

    def test_a_pin_without_a_digest_stops_the_check(self) -> None:
        with self.assertRaises(ToolError):
            pinned_reference("FROM ghcr.io/example/filament-catalog:19\n")

    def test_the_build_must_refuse_the_named_catalog_for_its_artifact_type(self) -> None:
        refused = (
            f"#9 0.412 unsupported filament catalog type for {OTHER}: "
            "got application/vnd.burdick-dev.filament-catalog.v4, "
            "expected application/vnd.prism3d.filament-catalog.v11\n#9 ERROR\n"
        )
        self.assertTrue(refused_by_name(refused, OTHER))

    def test_refusing_the_pinned_catalog_instead_does_not_count(self) -> None:
        pinned = "#9 0.4 unsupported filament catalog type for ghcr.io/example/filament-catalog:19: got old\n"
        self.assertFalse(refused_by_name(pinned, OTHER))

    def test_a_failure_for_another_reason_does_not_count(self) -> None:
        unreachable = f"#9 0.4 {OTHER} is unreachable\n#9 ERROR\n"
        self.assertFalse(refused_by_name(unreachable, OTHER))


if __name__ == "__main__":
    unittest.main()
