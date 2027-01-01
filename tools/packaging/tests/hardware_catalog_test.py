import gzip
import hashlib
import io
import json
import sqlite3
import subprocess
import unittest
from collections.abc import Sequence
from contextlib import closing, redirect_stderr
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from tools.packaging import hardware_catalog as catalog

SCHEMA = """
    CREATE TABLE hardware (
        id TEXT PRIMARY KEY, kind TEXT, brand_id TEXT DEFAULT 'maker', name TEXT, discontinued INTEGER
    );
    CREATE TABLE hardware_values (
        hardware_id TEXT, variant TEXT, field TEXT, item INTEGER, number REAL, number_max REAL,
        unit TEXT, text TEXT, conditions TEXT, PRIMARY KEY(hardware_id, variant, field, item)
    );
    CREATE TABLE hardware_fit (
        hardware_id TEXT, variant TEXT, printer_id TEXT, level TEXT, condition TEXT,
        PRIMARY KEY(hardware_id, variant, printer_id)
    );
    CREATE TABLE hardware_terms (
        vocabulary TEXT, id TEXT, name TEXT, term TEXT, PRIMARY KEY(vocabulary, id)
    );
    INSERT INTO hardware_terms VALUES ('brands', 'maker', 'Maker', '{"name":"Maker"}');
"""


class ProjectSlicerCatalog(unittest.TestCase):
    def setUp(self) -> None:
        self.db = sqlite3.connect(":memory:")
        self.addCleanup(self.db.close)
        self.db.executescript(SCHEMA)
        self.db.executescript("""
            INSERT INTO hardware (id, kind, name) VALUES
                ('model-a', 'printer', 'Model A'), ('model-b', 'printer', 'Model B'),
                ('plate', 'plate', 'Fictional plate'),
                ('nozzle', 'nozzle', 'Fictional nozzle'),
                ('unmeasured', 'nozzle', 'Unmeasured 0.6 mm nozzle'),
                ('hotend', 'hotend', 'Fictional hotend');
        """)

    def models(self) -> dict[str, catalog.Model]:
        return {model["id"]: model for model in catalog.project(self.db)}

    def test_only_exact_unconditional_drop_in_rows_contribute_parts(self) -> None:
        self.db.executescript("""
            INSERT INTO hardware_fit VALUES
                ('plate', 'wide', 'model-b', 'drop-in', NULL),
                ('plate', 'wide', 'model-a', 'adapter', NULL),
                ('plate', 'narrow', 'model-a', 'drop-in', NULL),
                ('plate', 'printed', 'model-a', 'printed-part', NULL),
                ('plate', 'wrong', 'model-a', 'not-compatible', NULL),
                ('plate', 'caveat', 'model-a', 'drop-in', 'Only when modified'),
                ('plate', 'size-specific', 'model-a', 'drop-in', NULL),
                ('plate', 'tool-specific', 'model-a', 'drop-in', NULL),
                ('plate', 'stray', 'unpublished-model', 'drop-in', NULL),
                ('unmeasured', '', 'model-a', 'drop-in', NULL),
                ('hotend', '', 'model-a', 'drop-in', NULL);
            INSERT INTO hardware_values (hardware_id, variant, field, item, text) VALUES
                ('plate', 'wide', 'name', 0, 'Model A or Model B'),
                ('plate', 'narrow', 'name', 0, 'Narrow'),
                ('plate', 'size-specific', 'fit.model-a.variants', 0, 'large'),
                ('plate', 'tool-specific', 'fit.model-a.positions', 0, '2'),
                ('nozzle', '', 'fit.model-a.level', 0, 'drop-in');
            INSERT INTO hardware_values (hardware_id, variant, field, item, number, unit) VALUES
                ('hotend', '', 'variants.diameter', 0, 0.4, 'mm'),
                ('nozzle', '', 'variants.diameter', 0, 0.4, 'mm');
        """)
        models = self.models()
        self.assertEqual(
            models["model-a"]["surfaces"], [{"id": "plate:narrow", "name": "Fictional plate (Narrow)", "finish": None}]
        )
        self.assertEqual(
            models["model-b"]["surfaces"],
            [{"id": "plate:wide", "name": "Fictional plate (Model A or Model B)", "finish": None}],
        )
        self.assertEqual(models["model-a"]["nozzles"], [])

    def test_nozzle_options_use_typed_diameter_and_facts_from_the_same_item(self) -> None:
        self.db.executescript("""
            INSERT INTO hardware_fit VALUES ('nozzle', 'v2', 'model-a', 'drop-in', NULL);
            INSERT INTO hardware_values (hardware_id, variant, field, item, number, number_max, unit, text) VALUES
                ('nozzle', 'v2', 'variants.diameter', 0, 0.4, NULL, 'mm', NULL),
                ('nozzle', 'v2', 'variants.diameter', 3, 400, NULL, 'um', NULL),
                ('nozzle', 'v2', 'variants.material', 3, NULL, NULL, NULL, 'brass'),
                ('nozzle', 'v2', 'variants.flow', 3, NULL, NULL, NULL, 'high-flow'),
                ('nozzle', 'v2', 'variants.diameter', 4, NULL, NULL, 'mm', '0.6'),
                ('nozzle', 'v2', 'variants.diameter', 5, 0.7, 0.9, 'mm', NULL),
                ('nozzle', 'v2', 'variants.diameter', 6, 1, NULL, 'in', NULL),
                ('nozzle', 'v2', 'flow_rates.diameter', 0, 0.8, NULL, 'mm', NULL),
                ('nozzle', '', 'variants.diameter', 0, 0.2, NULL, 'mm', NULL);
        """)
        expected = [
            {
                "id": "nozzle:v2:400:-:-",
                "name": "Fictional nozzle",
                "diameterMicrons": 400,
                "material": None,
                "flow": None,
            },
            {
                "id": "nozzle:v2:400:brass:high-flow",
                "name": "Fictional nozzle",
                "diameterMicrons": 400,
                "material": "brass",
                "flow": "high-flow",
            },
        ]
        self.assertEqual(self.models()["model-a"]["nozzles"], expected)
        self.db.execute("UPDATE hardware_values SET item = 20 - item")
        self.assertEqual(self.models()["model-a"]["nozzles"], expected)

    def test_geometry_preserves_points_and_omits_size_dependent_or_incomplete_envelopes(self) -> None:
        self.db.executemany(
            """INSERT INTO hardware_values (hardware_id, variant, field, item, number, unit)
               VALUES ('model-a', '', ?, ?, ?, 'mm')""",
            [
                (f"volume.{field}.{axis}", item, point[i])
                for field, points in {
                    "outline.polygon": [(-1, -2), (3, -2), (3, 4), (-1, 4)],
                    "keep_outs.0": [(0, 1), (1, 1), (1, 2)],
                }.items()
                for item, point in reversed(list(enumerate(points)))
                for i, axis in enumerate(("x", "y"))
            ]
            + [("volume.height", 0, 250)],
        )
        self.db.execute("""
            INSERT INTO hardware_values (hardware_id, variant, field, item, number, unit)
            VALUES ('model-a', 'large', 'volume.height', 0, 300, 'mm')
        """)
        models = self.models()
        self.assertIsNone(models["model-a"]["volume"])
        self.assertIsNone(models["model-b"]["volume"])
        self.db.execute("DELETE FROM hardware_values WHERE variant = 'large'")
        self.assertEqual(
            self.models()["model-a"]["volume"],
            {
                "outlineMm": [(-1, -2), (3, -2), (3, 4), (-1, 4)],
                "keepOutsMm": [[(0, 1), (1, 1), (1, 2)]],
                "heightMm": 250,
            },
        )
        self.db.execute("DELETE FROM hardware_values WHERE field = 'volume.keep_outs.0.y' AND item = 2")
        self.assertIsNone(self.models()["model-a"]["volume"])


class ProjectPrinterAppearance(unittest.TestCase):
    def setUp(self) -> None:
        self.db = sqlite3.connect(":memory:")
        self.addCleanup(self.db.close)
        self.db.executescript(SCHEMA)
        self.db.execute("INSERT INTO hardware (id, kind, name) VALUES ('model', 'printer', 'Model')")

    def appearance(self) -> tuple[object, object, object]:
        (model,) = catalog.project(self.db)
        return model["colorway"], model["toolPositions"], model["toolChanger"]

    def test_missing_facts_stay_unknown(self) -> None:
        self.assertEqual(self.appearance(), (None, None, None))

    def test_first_complete_colorway_and_the_base_tools(self) -> None:
        self.db.executescript("""
            INSERT INTO hardware_values (hardware_id, variant, field, item, text) VALUES
                ('model', '', 'colorways.a-partial.body', 0, '#111111'),
                ('model', '', 'colorways.second.body', 0, '#222222'),
                ('model', '', 'colorways.second.accent', 0, '#333333'),
                ('model', '', 'colorways.third.body', 0, '#444444'),
                ('model', '', 'colorways.third.accent', 0, '#555555'),
                ('model', '', 'tools.changer', 0, 'toolhead');
            INSERT INTO hardware_values (hardware_id, variant, field, item, number) VALUES
                ('model', '', 'tools.positions', 0, 5),
                ('model', 'small', 'tools.positions', 0, 1);
        """)
        self.assertEqual(self.appearance(), ({"body": "#222222", "accent": "#333333"}, 5, "toolhead"))

    def test_the_local_api_enclosure_and_sizes_describe_the_model(self) -> None:
        self.db.executescript("""
            INSERT INTO hardware_values (hardware_id, variant, field, item, text) VALUES
                ('model', '', 'local_api', 0, 'moonraker'),
                ('model', '', 'motion', 0, 'corexy'),
                ('model', '', 'capabilities.enclosure.availability', 0, 'stock');
            INSERT INTO hardware_values (hardware_id, variant, field, item, number, unit) VALUES
                ('model', 'small', 'volume.height', 0, 100, 'mm'),
                ('model', 'large', 'volume.height', 0, 200, 'mm'),
                ('model', 'large', 'volume.outline.polygon.x', 0, 0, 'mm');
        """)
        (model,) = catalog.project(self.db)
        self.assertEqual(
            (model["brand"], model["localApi"], model["motion"], model["enclosure"], model["sizes"]),
            ({"id": "maker", "name": "Maker"}, ["moonraker"], "corexy", "stock", 2),
        )

    def test_an_unknown_changer_or_fractional_count_is_left_out(self) -> None:
        self.db.executescript("""
            INSERT INTO hardware_values (hardware_id, variant, field, item, text) VALUES
                ('model', '', 'tools.changer', 0, 'belt');
            INSERT INTO hardware_values (hardware_id, variant, field, item, number) VALUES
                ('model', '', 'tools.positions', 0, 1.5);
        """)
        self.assertEqual(self.appearance(), (None, None, None))


class ProjectSurfaceFinish(unittest.TestCase):
    def setUp(self) -> None:
        self.db = sqlite3.connect(":memory:")
        self.addCleanup(self.db.close)
        self.db.executescript(SCHEMA)
        self.db.executescript("""
            INSERT INTO hardware (id, kind, name) VALUES
                ('model', 'printer', 'Model'), ('plate', 'plate', 'Smooth printing plate');
            INSERT INTO hardware_fit VALUES ('plate', '', 'model', 'drop-in', NULL);
            INSERT INTO hardware_terms VALUES
                ('surfaces', 'film', 'Smooth finish', '{"finish":"textured"}'),
                ('surfaces', 'steel', 'Textured finish', '{"finish":"smooth"}'),
                ('surfaces', 'powder', 'Powder coat', '{"finish":"satin"}'),
                ('surfaces', 'unsupported', 'Unsupported finish', '{"finish":"glossy"}'),
                ('surfaces', 'unspecified', 'Unspecified finish', '{"description":"Smooth"}'),
                ('plate-formats', 'not-a-surface', 'Smooth finish', '{"finish":"smooth"}');
        """)

    def finishes(self) -> dict[str, str | None]:
        (model,) = catalog.project(self.db)
        return {plate["id"]: plate["finish"] for plate in model["surfaces"]}

    def test_finish_uses_the_surface_vocabulary_not_product_or_side_labels(self) -> None:
        self.db.executescript("""
            INSERT INTO hardware_values (hardware_id, variant, field, item, text) VALUES
                ('plate', '', 'sides.a.label', 0, 'Smooth finish');
        """)
        self.assertEqual(self.finishes(), {"plate": None})
        self.db.executescript("""
            INSERT INTO hardware_values (hardware_id, variant, field, item, text) VALUES
                ('plate', '', 'sides.a.surface', 0, 'film');
        """)
        self.assertEqual(self.finishes(), {"plate": "textured"})

    def test_satin_is_a_distinct_finish_and_cannot_override_a_different_side(self) -> None:
        self.db.executescript("""
            INSERT INTO hardware_values (hardware_id, variant, field, item, text) VALUES
                ('plate', '', 'sides.a.surface', 0, 'powder'),
                ('plate', '', 'sides.b.surface', 0, 'powder');
        """)
        self.assertEqual(self.finishes(), {"plate": "satin"})
        self.db.execute("UPDATE hardware_values SET text = 'steel' WHERE field = 'sides.b.surface'")
        self.assertEqual(self.finishes(), {"plate": None})

    def test_variant_inherits_each_side_without_overriding_other_sizes(self) -> None:
        self.db.executescript("""
            INSERT INTO hardware_fit VALUES
                ('plate', 'large', 'model', 'drop-in', NULL),
                ('plate', 'small', 'model', 'drop-in', NULL);
            INSERT INTO hardware_values (hardware_id, variant, field, item, text) VALUES
                ('plate', '', 'sides.a.surface', 0, 'steel'),
                ('plate', '', 'sides.b.surface', 0, 'steel'),
                ('plate', 'large', 'sides.a.surface', 0, 'film');
        """)
        self.assertEqual(self.finishes(), {"plate": "smooth", "plate:large": None, "plate:small": "smooth"})
        self.db.executescript("""
            INSERT INTO hardware_values (hardware_id, variant, field, item, text) VALUES
                ('plate', 'large', 'sides.b.surface', 0, 'film');
        """)
        self.assertEqual(self.finishes(), {"plate": "smooth", "plate:large": "textured", "plate:small": "smooth"})

    def test_unresolved_variant_side_does_not_fall_back_to_a_known_product_side(self) -> None:
        self.db.executescript("""
            INSERT INTO hardware_fit VALUES ('plate', 'large', 'model', 'drop-in', NULL);
            INSERT INTO hardware_values (hardware_id, variant, field, item, text, conditions) VALUES
                ('plate', '', 'sides.a.surface', 0, 'steel', NULL),
                ('plate', 'large', 'sides.a.surface', 0, 'steel', 'Only when modified');
        """)
        self.assertEqual(self.finishes(), {"plate": "smooth", "plate:large": None})

    def test_a_second_side_without_a_supported_unconditional_finish_keeps_the_product_neutral(self) -> None:
        self.db.executescript("""
            INSERT INTO hardware_values (hardware_id, variant, field, item, text) VALUES
                ('plate', '', 'sides.a.surface', 0, 'steel'),
                ('plate', '', 'sides.b.label', 0, 'Smooth finish');
        """)
        self.assertEqual(self.finishes(), {"plate": None})
        for term in ("unsupported", "unspecified", "not-a-surface", "unknown"):
            with self.subTest(term=term):
                self.db.execute(
                    """INSERT OR REPLACE INTO hardware_values (hardware_id, variant, field, item, text)
                       VALUES ('plate', '', 'sides.b.surface', 0, ?)""",
                    (term,),
                )
                self.assertEqual(self.finishes(), {"plate": None})

    def test_a_second_side_alone_cannot_set_the_product_finish(self) -> None:
        self.db.executescript("""
            INSERT INTO hardware_values (hardware_id, variant, field, item, text) VALUES
                ('plate', '', 'sides.b.surface', 0, 'steel');
        """)
        self.assertEqual(self.finishes(), {"plate": None})


def encode(data: object) -> bytes:
    return json.dumps(data).encode()


def digest(data: bytes) -> str:
    return f"sha256:{hashlib.sha256(data).hexdigest()}"


def release(failure: str = "") -> tuple[str, dict[str, bytes]]:
    """Serve a pinned OCI fixture; corrupt exactly one layer of trust at a time."""
    repository, version = "ghcr.io/example/hardware", "2026.12.1"
    with closing(sqlite3.connect(":memory:")) as db:
        db.executescript(SCHEMA)
        db.execute("INSERT INTO hardware (id, kind, name) VALUES ('one', 'printer', 'One')")
        archive = gzip.compress(db.serialize(), mtime=0)
    release_manifest = {
        "catalog": "hardware",
        "version": "wrong" if failure == "version" else version,
        "revision": "fixture-revision",
        "license": "MIT",
        "attribution": "Credit.",
        "sources": [{"id": "maker", "name": "Maker", "credit": "Maker credit."}],
        "files": {
            catalog.ARCHIVE: "wrong" if failure == "release checksum" else digest(archive).removeprefix("sha256:")
        },
    }
    blobs = {"manifest.json": encode(release_manifest), catalog.ARCHIVE: archive}
    layers = [
        {
            "mediaType": catalog.LAYER_TYPES[name],
            "digest": digest(data),
            "size": len(data),
            "annotations": {"org.opencontainers.image.title": name},
        }
        for name, data in blobs.items()
    ]
    oci = encode(
        {
            "schemaVersion": 2,
            "mediaType": "application/vnd.oci.image.manifest.v1+json",
            "artifactType": "wrong" if failure == "artifact type" else catalog.ARTIFACT_TYPE,
            "annotations": {
                "org.opencontainers.image.revision": "fixture-revision",
                "org.opencontainers.image.source": "https://example.com/hardware",
            },
            "layers": layers + layers[:1] if failure == "duplicate descriptor" else layers,
        }
    )
    reference = f"{repository}:{version}@{digest(oci)}"
    registry = {f"{repository}@{digest(data)}": data for data in blobs.values()}
    registry[f"{repository}@{digest(oci)}"] = b"corrupted" if failure == "OCI digest" else oci
    if failure == "layer digest":
        registry[f"{repository}@{digest(archive)}"] = b"corrupted"
    return reference, registry


class RegenerateSlicerCatalog(unittest.TestCase):
    def regenerate(self, output: Path, failure: str = "") -> int:
        reference, registry = release(failure)

        def oras(args: Sequence[str | Path], *, capture: bool) -> subprocess.CompletedProcess[str]:
            self.assertTrue(capture)
            # The registry has no tag-only entries. Both manifest and blob reads must use a digest.
            target = Path(args[-2])
            target.write_bytes(registry[str(args[-1])])
            return subprocess.CompletedProcess(args, 0)

        with (
            patch.object(catalog, "REFERENCE", reference),
            patch.object(catalog, "OUTPUT", output),
            patch.object(catalog, "run", oras),
            redirect_stderr(io.StringIO()),
        ):
            return catalog.main([])

    def test_regenerates_deterministically_with_all_source_credits(self) -> None:
        with TemporaryDirectory() as directory:
            output = Path(directory) / "catalog.json"
            self.assertEqual(self.regenerate(output), 0)
            generated = output.read_bytes()
            document = json.loads(generated)
            self.assertEqual(document["version"], "2026.12.1")
            self.assertEqual(
                document["models"],
                [
                    {
                        "id": "one",
                        "name": "One",
                        "brand": {"id": "maker", "name": "Maker"},
                        "localApi": [],
                        "motion": None,
                        "enclosure": None,
                        "sizes": 0,
                        "surfaces": [],
                        "nozzles": [],
                        "volume": None,
                        "colorway": None,
                        "toolPositions": None,
                        "toolChanger": None,
                    }
                ],
            )
            self.assertEqual(
                document["credits"]["sources"], [{"id": "maker", "name": "Maker", "credit": "Maker credit."}]
            )
            self.assertEqual(document["credits"]["attribution"], "Credit.")
            self.assertEqual(document["credits"]["licenseText"], catalog.MIT_NOTICE)
            # Build the projection again from independently packed input.
            self.assertEqual(self.regenerate(output), 0)
            self.assertEqual(output.read_bytes(), generated)

    def test_bad_release_never_replaces_the_projection(self) -> None:
        with TemporaryDirectory() as directory:
            output = Path(directory) / "catalog.json"
            output.write_bytes(b"kept")
            for failure in (
                "OCI digest",
                "artifact type",
                "duplicate descriptor",
                "layer digest",
                "version",
                "release checksum",
            ):
                with self.subTest(failure=failure):
                    self.assertEqual(self.regenerate(output, failure), 1)
                    self.assertEqual(output.read_bytes(), b"kept")
