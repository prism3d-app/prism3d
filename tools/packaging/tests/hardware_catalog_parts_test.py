import sqlite3
import unittest

from tools.packaging.hardware_catalog_parts import factory_parts, project_parts
from tools.packaging.tests.hardware_catalog_test import SCHEMA
from tools.process import ToolError


class PartsProjectionTest(unittest.TestCase):
    def setUp(self) -> None:
        self.db = sqlite3.connect(":memory:")
        self.addCleanup(self.db.close)
        self.db.executescript(SCHEMA)
        self.db.executescript("""
            INSERT INTO hardware VALUES
                ('model', 'printer', 'example', 'Example Model', 0),
                ('nozzle', 'nozzle', 'example', 'Example Nozzle', 0),
                ('plate', 'plate', 'example', 'Example Plate', 0);
            INSERT INTO hardware_terms VALUES ('brands', 'example', 'Example Tools', '{}');
        """)

    def test_part_sizes_keep_fit_scope_and_do_not_treat_a_range_as_a_size(self) -> None:
        self.db.executescript("""
            INSERT INTO hardware_fit VALUES ('nozzle', '', 'model', 'adapter', 'With the mount');
            INSERT INTO hardware_values VALUES
                ('nozzle', '', 'variants.diameter', 0, 400, NULL, 'um', NULL, NULL),
                ('nozzle', '', 'variants.material', 0, NULL, NULL, NULL, 'brass', NULL),
                ('nozzle', '', 'variants.diameter', 1, 0.6, NULL, 'mm', NULL, NULL),
                ('nozzle', '', 'variants.diameter', 2, 0.3, 0.9, 'mm', NULL, NULL),
                ('nozzle', '', 'fit.model.positions', 0, 2, NULL, NULL, NULL, NULL),
                ('nozzle', '', 'fit.model.max_units', 0, 3, NULL, NULL, NULL, NULL),
                ('plate', 'wide', 'format', 0, NULL, NULL, NULL, 'example-bed', NULL);
        """)
        nozzle, plate = project_parts(self.db)
        self.assertEqual((nozzle["id"], nozzle["brand"]), ("nozzle", "Example Tools"))
        self.assertEqual(
            [(size["nozzleDiameterMm"], size["material"]) for size in nozzle["sizes"]], [(0.4, "brass"), (0.6, None)]
        )
        self.assertEqual(
            nozzle["fit"],
            [
                {
                    "printerId": "model",
                    "variant": None,
                    "level": "adapter",
                    "condition": "With the mount",
                    "printerVariants": [],
                    "positions": [2],
                    "maxUnits": 3,
                }
            ],
        )
        self.assertEqual([(size["variant"], size["plateFormat"]) for size in plate["sizes"]], [("wide", "example-bed")])

    def test_only_published_limits_and_seller_links_are_included(self) -> None:
        self.db.executescript("""
            INSERT INTO hardware_values VALUES
                ('nozzle', '', 'limits.max_nozzle', 0, 290, NULL, 'degC', NULL, 'With the mount'),
                ('nozzle', '', 'links.store', 0, NULL, NULL, NULL, 'example-shop', NULL),
                ('nozzle', '', 'links.url', 0, NULL, NULL, NULL, 'https://shop.example/nozzle', NULL),
                ('nozzle', '', 'links.url', 1, NULL, NULL, NULL, 'http://shop.example/nozzle', NULL);
        """)
        nozzle, plate = project_parts(self.db)
        self.assertEqual(
            nozzle["limits"],
            [
                {
                    "name": "max_nozzle",
                    "variant": None,
                    "value": 290,
                    "maximum": None,
                    "unit": "degC",
                    "description": None,
                    "condition": "With the mount",
                }
            ],
        )
        self.assertEqual(
            nozzle["stores"],
            [
                {
                    "storeId": "example-shop",
                    "url": "https://shop.example/nozzle",
                    "variant": None,
                    "region": None,
                    "storeVariant": None,
                }
            ],
        )
        self.assertEqual((plate["sizes"], plate["fit"], plate["limits"], plate["stores"]), ([], [], [], []))

    def test_plate_dimensions_are_from_the_declared_format_without_guessing_missing_axes(self) -> None:
        self.db.executescript("""
            INSERT INTO hardware_terms VALUES
                ('plate-formats', 'wide', 'Wide',
                 '{"width":{"value":260,"unit":"mm"},"depth":{"value":250000,"unit":"um"}}'),
                ('plate-formats', 'small', 'Small', '{"width":{"value":100,"unit":"mm"}}'),
                ('plate-formats', 'unknown', 'Unknown', '{"width":{"value":true,"unit":"mm"}}');
            INSERT INTO hardware_values VALUES
                ('plate', 'wide', 'format', 0, NULL, NULL, NULL, 'wide', NULL),
                ('plate', 'small', 'format', 0, NULL, NULL, NULL, 'small', NULL),
                ('plate', 'unknown', 'format', 0, NULL, NULL, NULL, 'unknown', NULL);
        """)
        _, plate = project_parts(self.db)
        self.assertEqual(
            {size["variant"]: size["plateDimensions"] for size in plate["sizes"]},
            {"small": {"widthMm": 100, "depthMm": None}, "unknown": None, "wide": {"widthMm": 260, "depthMm": 250}},
        )

    def test_malformed_tool_positions_do_not_turn_a_scoped_fit_into_a_general_fit(self) -> None:
        self.db.executescript("""
            INSERT INTO hardware_fit VALUES ('nozzle', '', 'model', 'drop-in', NULL);
            INSERT INTO hardware_values VALUES
                ('nozzle', '', 'fit.model.positions', 0, 1.5, NULL, NULL, NULL, NULL);
        """)
        with self.assertRaises(ToolError):
            project_parts(self.db)

    def test_factory_parts_preserve_the_exact_printer_variant_and_ignore_fit_only(self) -> None:
        self.db.executescript("""
            INSERT INTO hardware_fit VALUES ('plate', '', 'model', 'drop-in', NULL);
            INSERT INTO hardware_values VALUES
                ('model', 'dual', 'tools.stock.2.nozzle', 0, NULL, NULL, NULL, 'nozzle', NULL),
                ('model', 'dual', 'tools.stock.2.nozzle_variant.diameter', 0, 0.6, NULL, 'mm', NULL, NULL),
                ('model', 'dual', 'tools.stock.2.nozzle_variant.material', 0, NULL, NULL, NULL, 'brass', NULL),
                ('model', 'dual', 'stock_plate', 0, NULL, NULL, NULL, 'unknown', NULL);
        """)
        self.assertEqual(
            factory_parts(self.db),
            [
                {
                    "printerId": "model",
                    "variant": "dual",
                    "fittings": [
                        {
                            "partId": "nozzle",
                            "position": "tool.2.nozzle",
                            "nozzleDiameterMm": 0.6,
                            "material": "brass",
                            "flow": None,
                            "condition": None,
                        }
                    ],
                }
            ],
        )
