"""Exercise offline adoption using the public, digest-bound rows, without a second catalog fixture."""

import gzip
import hashlib
import io
import json
import sqlite3
import unittest
from collections.abc import Sequence
from contextlib import closing, redirect_stderr
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from tools.packaging import print_profile_catalog as catalog
from tools.packaging import print_profile_projection as projection
from tools.packaging.tests.mutate import changed, without
from tools.process import ToolError


def digest(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def encode(value: object) -> bytes:
    return (json.dumps(value, sort_keys=True, separators=(",", ":")) + "\n").encode()


def database(path: Path) -> None:
    """Repack the committed rows. Page layout is local; logical digests must still match the release."""
    snapshot = json.loads(catalog.OUTPUT.read_bytes())
    with closing(sqlite3.connect(path)) as db:
        db.executescript("""
            PRAGMA user_version = 1;
            CREATE TABLE profiles (id TEXT PRIMARY KEY, scope, revision, sha256, chain, includes);
            CREATE TABLE settings (profile_id REFERENCES profiles(id), field, definition, setting,
                PRIMARY KEY (profile_id, field));
            CREATE TABLE defaults (printer_id, nozzle_microns, material_id, id UNIQUE, sha256, model_source,
                machine_id REFERENCES profiles(id), filament_id REFERENCES profiles(id),
                process_id REFERENCES profiles(id),
                PRIMARY KEY (printer_id, nozzle_microns, material_id));
        """)
        for profile in snapshot["profiles"].values():
            db.execute(
                "INSERT INTO profiles VALUES (?, ?, ?, ?, ?, ?)",
                (
                    profile["id"],
                    profile["scope"],
                    profile["revision"],
                    profile["sha256"],
                    json.dumps(profile["chain"]),
                    json.dumps(profile["includes"]),
                ),
            )
            db.executemany(
                "INSERT INTO settings VALUES (?, ?, ?, ?)",
                [
                    (profile["id"], key, json.dumps(profile["definitions"][key]), json.dumps(setting))
                    for key, setting in profile["settings"].items()
                ],
            )
        for setup in reversed(snapshot["defaults"]):
            db.execute(
                "INSERT INTO defaults VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    setup["printerId"],
                    setup["nozzleMicrons"],
                    setup["materialId"],
                    setup["id"],
                    setup["sha256"],
                    json.dumps(setup["modelSource"]),
                    setup["machineId"],
                    setup["filamentId"],
                    setup["processId"],
                ),
            )
        db.commit()


class PublishedDefaults(unittest.TestCase):
    def setUp(self) -> None:
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        path = Path(temp.name) / "catalog.sqlite"
        database(path)
        self.db = sqlite3.connect(":memory:")
        self.addCleanup(self.db.close)
        with closing(sqlite3.connect(path)) as fixture:
            fixture.backup(self.db)
        self.snapshot = json.loads(catalog.OUTPUT.read_bytes())
        self.manifest: projection.Manifest = self.snapshot["manifest"]

    def test_committed_rows_reconstruct_the_reviewed_release_and_its_notices(self) -> None:
        self.assertEqual(self.snapshot["reference"], catalog.REFERENCE)
        self.assertEqual(self.snapshot["manifestSha256"], catalog.MANIFEST_SHA256)
        self.assertEqual(digest(encode(self.manifest)), catalog.MANIFEST_SHA256)
        self.assertEqual(
            {name: digest(notice.encode()) for name, notice in self.snapshot["notices"].items()},
            {name: sha for name, sha in self.manifest["files"].items() if name != "catalog.sqlite.gz"},
        )
        defaults, profiles = projection.project(self.db, self.manifest)
        self.assertEqual((len(defaults), len(profiles)), (167, 107))
        self.assertEqual(defaults, self.snapshot["defaults"])
        self.assertEqual(profiles, self.snapshot["profiles"])
        targets = {(item["printerId"], item["nozzleMicrons"], item["materialId"]) for item in defaults}
        self.assertEqual(len(targets), 167)
        self.assertEqual(tuple(len(set(axis)) for axis in zip(*targets, strict=True)), (10, 4, 13))
        self.assertNotIn(("bambu-a1", 401, "pla"), targets)

    def test_generic_a1_preserves_inherited_and_declaration_origins(self) -> None:
        defaults, profiles = projection.project(self.db, self.manifest)
        card = next(
            d for d in defaults if (d["printerId"], d["nozzleMicrons"], d["materialId"]) == ("bambu-a1", 400, "pla")
        )
        process = profiles[card["processId"]]
        self.assertEqual(
            process["settings"]["wall-loops.shell"],
            {"mode": "explicit", "source": {"chain_index": 0, "key": "wall_loops"}, "unit": "count", "value": 2},
        )
        self.assertEqual(process["chain"][0]["path"], "resources/profiles/BBL/process/fdm_process_common.json")
        self.assertEqual(process["settings"]["layer-height.regular"]["value"], 0.2)
        self.assertEqual(
            process["settings"]["brim.type"],
            {"mode": "automatic", "source": {"definition": self.manifest["declaration"], "key": "brim_type"}},
        )
        self.assertEqual(process["definitions"]["overlap.wall"]["basis"], "bambu-studio:wall-inset")

    def test_preserves_includes_surface_refusal_and_both_flow_variants(self) -> None:
        defaults, profiles = projection.project(self.db, self.manifest)
        card = next(
            d for d in defaults if (d["printerId"], d["nozzleMicrons"], d["materialId"]) == ("bambu-h3c", 200, "hips")
        )
        filament = profiles[card["filamentId"]]
        self.assertEqual(len(filament["includes"]), 2)
        self.assertEqual(filament["settings"]["bed-temperature.cool"]["mode"], "unsupported")
        self.assertEqual(
            profiles[card["processId"]]["settings"]["speed.outer-wall"]["entries"],
            [
                {"mode": "explicit", "tool": 1, "unit": "mm/s", "value": 100, "variant": "standard"},
                {"mode": "explicit", "tool": 1, "unit": "mm/s", "value": 100, "variant": "high-flow"},
            ],
        )

    def test_archived_hashes_match_the_order_and_utf8_encoding_consumed_by_the_browser(self) -> None:
        defaults, profiles = projection.project(self.db, self.manifest)
        hashes = catalog.snapshot_hashes(defaults, profiles)
        self.assertEqual(len(set(hashes)), 167)
        self.assertEqual(hashes, json.loads(catalog.ACCEPTED.read_bytes()))
        self.assertEqual(hashes, catalog.snapshot_hashes(self.snapshot["defaults"], self.snapshot["profiles"]))
        self.assertEqual(hashes[16], "9345b95794a8aaaa9619c363b96cf5b2a4264dda085b1af891db9fbba8bb6ae9")
        self.assertEqual(catalog.compact([{"unit": "µm", "value": 400.0}]), '[{"unit":"µm","value":400}]'.encode())

    def test_rejects_wrong_schema_broken_links_and_changes_to_verified_content(self) -> None:
        for statement in (
            "PRAGMA user_version = 2",
            "ALTER TABLE profiles ADD COLUMN native TEXT",
            "UPDATE defaults SET machine_id = 'absent'",
            "UPDATE profiles SET revision = 'other'",
            "UPDATE profiles SET chain = '[]'",
            "UPDATE profiles SET includes = '{}' WHERE includes = '[]'",
            "UPDATE profiles SET chain = json_remove(chain, '$[0]')",
            "UPDATE profiles SET includes = '[]' WHERE includes != '[]'",
            "UPDATE profiles SET chain = json_insert(chain, '$[#]', json_extract(chain, '$[0]'))",
            "DELETE FROM settings WHERE field = 'wall-loops.shell'",
            "UPDATE settings SET setting = json_set(setting, '$.source.chain_index', -1) WHERE field = 'flow.ratio'",
            "UPDATE settings SET setting = json_set(setting, '$.source.definition.path', 'x') "
            "WHERE field = 'brim.type'",
            "UPDATE settings SET setting = json_set(setting, '$.value', 7) WHERE field = 'wall-loops.shell'",
            "UPDATE settings SET definition = json_set(definition, '$.basis', 'unknown') WHERE field = 'overlap.wall'",
            "UPDATE defaults SET process_id = filament_id",
            "UPDATE defaults SET sha256 = 'wrong'",
            "DELETE FROM defaults WHERE material_id = 'pla'",
        ):
            with self.subTest(statement=statement):
                self.db.execute("SAVEPOINT damage")
                try:
                    self.db.execute(statement)
                    with self.assertRaises(ToolError):
                        projection.project(self.db, self.manifest)
                finally:
                    self.db.execute("ROLLBACK TO damage")
                    self.db.execute("RELEASE damage")
        with self.assertRaises(ToolError):
            projection.project(self.db, {**self.manifest, "review_sha256": "wrong"})


class AdoptRelease(unittest.TestCase):
    def setUp(self) -> None:
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        work = Path(temp.name)
        path = work / "fixture.sqlite"
        database(path)
        raw = path.read_bytes()
        snapshot = json.loads(catalog.OUTPUT.read_bytes())
        self.manifest = snapshot["manifest"]
        self.notices = snapshot["notices"]
        self.files = {name: text.encode() for name, text in self.notices.items()}
        archive = gzip.compress(raw, mtime=0)
        self.files["catalog.sqlite.gz"] = archive
        self.manifest["database_sha256"] = digest(raw)
        self.manifest["files"]["catalog.sqlite.gz"] = digest(archive)
        self.files["manifest.json"] = encode(self.manifest)
        self.output = work / "defaults.json"
        self.accepted = work / "accepted.json"
        self.output.write_bytes(b"last usable defaults")
        self.history = encode(["a" * 64])
        self.accepted.write_bytes(self.history)
        for name, value in (
            ("OUTPUT", self.output),
            ("ACCEPTED", self.accepted),
            ("ARCHIVE_SHA256", digest(archive)),
            ("DATABASE_SHA256", digest(raw)),
            ("MANIFEST_SHA256", digest(self.files["manifest.json"])),
        ):
            self.enterContext(patch.object(catalog, name, value))

    def oci_manifest(self, damage: str) -> bytes:
        layers = [
            {
                "mediaType": media,
                "digest": f"sha256:{digest(self.files[name])}",
                "size": len(self.files[name]),
                "annotations": {"org.opencontainers.image.title": name},
            }
            for name, media in catalog.LAYER_TYPES.items()
        ]
        if damage == "duplicate":
            layers.append(layers[0])
        elif damage == "missing":
            layers.pop()
        elif damage == "media":
            layers[0]["mediaType"] = "application/octet-stream"
        elif damage == "size":
            layers[0]["size"] = 4
        return encode(
            {
                "schemaVersion": 2,
                "mediaType": "application/vnd.oci.image.manifest.v1+json",
                "artifactType": "review" if damage == "type" else "application/vnd.prism3d.print-profiles.v1",
                "annotations": {
                    "org.opencontainers.image.revision": "other" if damage == "revision" else catalog.REVISION,
                    "org.opencontainers.image.source": "https://github.com/prism3d-app/prism3d-print-profile-catalog",
                    "org.opencontainers.image.version": "2027.1.0",
                },
                "layers": layers,
            }
        )

    def attempt(self, damage: str = "") -> int:
        oci = self.oci_manifest(damage)
        repo = "ghcr.io/example/defaults"
        registry = {f"{repo}@sha256:{digest(data)}": data for data in self.files.values()}
        registry[f"{repo}@sha256:{digest(oci)}"] = b"bad" if damage == "digest" else oci
        if damage == "blob":
            registry[f"{repo}@sha256:{digest(self.files['NOTICE.md'])}"] = b"bad"

        def oras(args: Sequence[str | Path], *, capture: bool) -> None:
            if damage == "offline":
                raise ToolError("unavailable")
            self.assertTrue(capture)
            Path(args[-2]).write_bytes(registry[str(args[-1])])

        with (
            patch.object(catalog, "REFERENCE", f"{repo}:2027.1.0@sha256:{digest(oci)}"),
            patch.object(catalog, "run", oras),
            redirect_stderr(io.StringIO()),
        ):
            return catalog.main([])

    def assert_refused(self, damage: str = "") -> None:
        self.assertEqual(self.attempt(damage), 1)
        self.assertEqual(self.output.read_bytes(), b"last usable defaults")
        self.assertEqual(self.accepted.read_bytes(), self.history)

    def test_refuses_bad_oci_input_then_recovers_without_losing_snapshot_history(self) -> None:
        for damage in ("offline", "digest", "type", "revision", "missing", "duplicate", "media", "size", "blob"):
            with self.subTest(damage=damage):
                self.assert_refused(damage)
        self.assertEqual(self.attempt(), 0)
        generated = self.output.read_bytes()
        result = json.loads(generated)
        self.assertEqual(result["notices"], self.notices)
        self.assertEqual((len(result["defaults"]), len(result["profiles"])), (167, 107))
        history = self.accepted.read_bytes()
        self.assertEqual(json.loads(history)[0], "a" * 64)
        self.assertEqual(len(json.loads(history)), 168)
        self.assertEqual(self.attempt(), 0)
        self.assertEqual(self.output.read_bytes(), generated)
        self.assertEqual(self.accepted.read_bytes(), history)

    def test_refuses_even_an_internally_consistent_oci_with_unapproved_release_metadata(self) -> None:
        for manifest in (
            changed(self.manifest, "version", to="review"),
            changed(self.manifest, "redistribution", to="pending"),
            changed(self.manifest, "source", "rights", "redistribution", to="pending"),
            changed(self.manifest, "references", "hardware", "rights", "redistribution", to="pending"),
            changed(self.manifest, "references", "filament", "rights", "license_sha256", to="bad"),
            changed(self.manifest, "references", "hardware", "commit", to="wrong"),
            changed(self.manifest, "references", "filament", "commit", to="wrong"),
            changed(self.manifest, "database_sha256", to="wrong"),
            changed(self.manifest, "review_sha256", to="wrong"),
            changed(self.manifest, "files", "NOTICE.md", to="wrong"),
            without(self.manifest, "files", "hardware-LICENSE"),
        ):
            self.files["manifest.json"] = encode(manifest)
            with (
                self.subTest(digest=digest(self.files["manifest.json"])),
                patch.object(catalog, "MANIFEST_SHA256", digest(self.files["manifest.json"])),
            ):
                self.assert_refused()

    def test_requires_the_external_manifest_pin_even_when_every_layer_matches(self) -> None:
        with patch.object(catalog, "MANIFEST_SHA256", "0" * 64):
            self.assert_refused()

    def test_a_failed_atomic_replace_leaves_the_last_good_release_intact(self) -> None:
        with patch.object(Path, "replace", side_effect=OSError("read-only")):
            self.assert_refused()
