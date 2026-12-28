import sqlite3
import tarfile
import unittest
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch
from uuid import UUID

from tools.packaging.checks import Problem
from tools.packaging.owner_schema import MIGRATION_COUNTS, OWNER_TABLES
from tools.packaging.recovery import (
    INVENTORY_COUNTS,
    SEEDED_LABELS,
    Images,
    Rule,
    Run,
    check_empty,
    check_inventory,
    check_library,
    check_migration_dependencies,
    check_refusal,
    check_unused,
    copy_sqlite_files,
    images,
    sqlite_owner,
)
from tools.packaging.recovery_layout import (
    HOST,
    MACHINES,
    MIXED,
    MOUNTED,
    POSTGRES_STANDALONE,
    POSTGRES_WORKSHOP,
    STORAGE,
    WITHOUT_PROJECTS,
    WITHOUT_WORKFLOW,
    WORKSHOP,
    IsolationRule,
    check_isolation,
)
from tools.packaging.tests.mutate import added, changed, without
from tools.process import ROOT, ToolError

PROJECT = "prism3d-check-workshop-0123"


def isolated() -> dict[str, object]:
    def built(*, runtime: bool) -> dict[str, object]:
        return {
            "build": {"target": "prism3d", "context": str(ROOT)},
            "environment": {
                "DATABASE_URL": "postgres://prism3d@postgres/prism3d",
                "PRISM3D_MACHINES_DATABASE_URL": "postgres://machines@machines-postgres/machines",
                "PRISM3D_FILAMENT_DATABASE_URL": "postgres://filament@filament-postgres/filament",
                "PRISM3D_PRODUCTION_DATABASE_URL": "postgres://production@production-postgres/production",
            },
            "networks": dict.fromkeys(("database", "machines_database", "filament_database", "production_database")),
            "volumes": [
                mount("prism3d_database", "/var/lib/prism3d/database"),
                *([mount("prism3d_settings", "/var/lib/prism3d/settings")] if runtime else []),
            ],
        }

    return {
        "name": PROJECT,
        "networks": {
            name: {"name": f"{PROJECT}_{name}", "internal": True}
            for name in (
                "default",
                "database",
                "machines_database",
                "filament_database",
                "projects_database",
                "slicer_database",
                "storage_database",
                "production_database",
            )
        },
        "volumes": {
            name: {"name": f"{PROJECT}_{name}"}
            for name in (
                "postgres_data",
                "machines_data",
                "filament_data",
                "projects_data",
                "production_data",
                "storage_data",
                "slicer_data",
                "prism3d_database",
                "prism3d_settings",
                "projects_storage",
            )
        },
        "services": {
            "filament-postgres": postgres("filament", "filament_data", "filament_database"),
            "machines-postgres": postgres("machines", "machines_data", "machines_database"),
            "postgres": postgres("prism3d", "postgres_data", "database"),
            "prism3d": built(runtime=True),
            "production-postgres": postgres("production", "production_data", "production_database"),
            "projects": {
                "build": {"target": "projects", "context": str(ROOT)},
                "environment": {
                    "DATABASE_URL": "postgres://projects@projects-postgres/projects",
                    "PRISM3D_STORAGE_DATABASE_URL": "postgres://storage@storage-postgres/storage",
                    "PRISM3D_SLICER_DATABASE_URL": "postgres://slicer@slicer-postgres/slicer",
                    "PROJECT_STORAGE_DATA_DIR": "/var/lib/project-storage",
                },
                "networks": {
                    "default": None,
                    "projects_database": None,
                    "storage_database": None,
                    "slicer_database": None,
                },
                "volumes": [mount("projects_storage", "/var/lib/project-storage")],
            },
            "projects-postgres": postgres("projects", "projects_data", "projects_database"),
            "storage-postgres": postgres("storage", "storage_data", "storage_database"),
            "slicer-postgres": postgres("slicer", "slicer_data", "slicer_database"),
            "proxy": {"ports": []},
            "workshop-schema": built(runtime=False),
        },
    }


def mount(volume: str, path: str) -> dict[str, object]:
    return {"type": "volume", "source": volume, "target": path, "volume": {}}


def postgres(owner: str, volume: str, network: str) -> dict[str, object]:
    data = mount(volume, "/var/lib/postgresql/data")
    return {
        "environment": {"POSTGRES_USER": owner, "POSTGRES_DB": owner},
        "volumes": [data],
        "networks": {network: None},
    }


class Isolation(unittest.TestCase):
    def test_a_package_confined_to_its_own_project_has_no_problem(self) -> None:
        self.assertEqual(check_isolation(isolated(), PROJECT, POSTGRES_WORKSHOP), [])

    def test_each_way_the_run_could_touch_something_else_is_named(self) -> None:
        valid = isolated()
        cases: list[tuple[Problem, object]] = [
            (Problem(IsolationRule.PROJECT_NAME), changed(valid, "name", to="prism3d")),
            (Problem(IsolationRule.SERVICES), without(valid, "services", "proxy")),
            (
                Problem(IsolationRule.PUBLISHED, "proxy"),
                added(valid, "services", "proxy", "ports", item={"published": "8080"}),
            ),
            (Problem(IsolationRule.PUBLISHED, "proxy"), changed(valid, "services", "proxy", "network_mode", to="host")),
            (Problem(IsolationRule.NETWORK_INTERNAL, "default"), without(valid, "networks", "default", "internal")),
            (
                Problem(IsolationRule.SHARED_RESOURCE, "default"),
                changed(valid, "networks", "default", "external", to=True),
            ),
            (
                Problem(IsolationRule.SHARED_RESOURCE, "postgres_data"),
                changed(valid, "volumes", "postgres_data", "name", to="prism3d_postgres_data"),
            ),
            (
                Problem(IsolationRule.POSTGRES_VOLUME, "postgres"),
                changed(valid, "services", "postgres", "volumes", 0, "type", to="tmpfs"),
            ),
            (
                Problem(IsolationRule.APP_SOURCE, "prism3d"),
                changed(valid, "services", "prism3d", "image", to="prism3d:published"),
            ),
            (
                Problem(IsolationRule.APP_SOURCE, "prism3d"),
                changed(valid, "services", "prism3d", "environment", "DATABASE_URL", to="postgres://db.example.org/x"),
            ),
            (
                Problem(IsolationRule.APP_SOURCE, "workshop-schema"),
                changed(
                    valid,
                    "services",
                    "workshop-schema",
                    "environment",
                    "DATABASE_URL",
                    to="postgres://db.example.org/x",
                ),
            ),
        ]
        for problem, config in cases:
            with self.subTest(problem=problem):
                self.assertEqual(check_isolation(config, PROJECT, POSTGRES_WORKSHOP), [problem])

    def test_workshop_rejects_an_extra_legacy_filament_service(self) -> None:
        config = changed(isolated(), "services", "filament", to={})
        self.assertEqual(check_isolation(config, PROJECT, POSTGRES_WORKSHOP), [Problem(IsolationRule.SERVICES)])

    def test_filament_needs_its_own_database_role_and_volume(self) -> None:
        valid = isolated()
        cases = [
            (
                IsolationRule.POSTGRES_VOLUME,
                changed(valid, "services", "filament-postgres", "volumes", 0, "source", to="postgres_data"),
            ),
            (
                IsolationRule.POSTGRES_IDENTITY,
                changed(valid, "services", "filament-postgres", "environment", "POSTGRES_USER", to="prism3d"),
            ),
        ]
        for rule, config in cases:
            with self.subTest(rule=rule):
                self.assertEqual(
                    check_isolation(config, PROJECT, POSTGRES_WORKSHOP), [Problem(rule, "filament-postgres")]
                )

    def test_filament_postgres_is_private_to_its_two_consumers(self) -> None:
        valid = isolated()
        for config in (
            without(valid, "services", "workshop-schema", "networks", "filament_database"),
            changed(valid, "services", "proxy", "networks", to={"filament_database": None}),
            changed(valid, "services", "filament-postgres", "networks", "default", to=None),
        ):
            with self.subTest(config=config):
                self.assertEqual(
                    check_isolation(config, PROJECT, POSTGRES_WORKSHOP),
                    [Problem(IsolationRule.OWNER_NETWORK, "filament-postgres")],
                )

    def test_both_workshop_consumers_must_use_filaments_database(self) -> None:
        for app in ("prism3d", "workshop-schema"):
            with self.subTest(app=app):
                config = changed(
                    isolated(),
                    "services",
                    app,
                    "environment",
                    "PRISM3D_FILAMENT_DATABASE_URL",
                    to="postgres://prism3d@postgres/prism3d",
                )
                self.assertEqual(
                    check_isolation(config, PROJECT, POSTGRES_WORKSHOP), [Problem(IsolationRule.APP_SOURCE, app)]
                )

    def test_production_database_is_not_reachable_from_projects(self) -> None:
        leaked = changed(isolated(), "services", "projects", "networks", "production_database", to=None)
        self.assertEqual(
            check_isolation(leaked, PROJECT, POSTGRES_WORKSHOP),
            [Problem(IsolationRule.OWNER_NETWORK, "production-postgres")],
        )

    def test_standalone_keeps_only_host_and_filament_databases(self) -> None:
        standalone = {
            "name": PROJECT,
            "networks": {
                name: {"name": f"{PROJECT}_{name}", "internal": True}
                for name in ("default", "database", "host_database")
            },
            "volumes": {
                name: {"name": f"{PROJECT}_{name}"} for name in ("postgres_data", "host_data", "filament_database")
            },
            "services": {
                "filament": {
                    "build": {"target": "filament", "context": str(ROOT)},
                    "environment": {
                        "DATABASE_URL": "postgres://prism3d@host-postgres/prism3d",
                        "PRISM3D_FILAMENT_DATABASE_URL": "postgres://filament@postgres/filament",
                    },
                    "networks": {"database": None, "host_database": None},
                    "volumes": [mount("filament_database", "/var/lib/filament/database")],
                },
                "postgres": postgres("filament", "postgres_data", "database"),
                "host-postgres": postgres("prism3d", "host_data", "host_database"),
                "proxy": {},
            },
        }
        self.assertEqual(check_isolation(standalone, PROJECT, POSTGRES_STANDALONE), [])

    def test_anything_already_under_the_project_name_refuses_the_run(self) -> None:
        self.assertEqual(check_unused("", "\n", "", ""), [])
        self.assertEqual(check_unused("", "0123abcd\n", "", ""), [Problem(Rule.REUSED)])


def sqlite_workshop() -> dict[str, object]:
    data = "prism3d_database"
    settings = "prism3d_settings"
    storage = "projects_storage"
    db_mount = mount(data, "/var/lib/prism3d/database")
    build = {"target": "prism3d", "context": str(ROOT)}
    return {
        "name": PROJECT,
        "services": {
            "prism3d": {"build": build, "volumes": [db_mount, mount(settings, "/var/lib/prism3d/settings")]},
            "workshop-schema": {"build": build, "volumes": [db_mount]},
            "projects": {
                "build": {"target": "projects", "context": str(ROOT)},
                "environment": {"PROJECT_STORAGE_DATA_DIR": "/var/lib/project-storage"},
                "volumes": [mount(storage, "/var/lib/project-storage")],
            },
            "proxy": {},
        },
        "networks": {"default": {"name": f"{PROJECT}_default", "internal": True}},
        "volumes": {volume: {"name": f"{PROJECT}_{volume}"} for volume in (data, settings, storage)},
    }


class DefaultIsolation(unittest.TestCase):
    def test_default_uses_persistent_local_files_and_no_postgres_service_or_url(self) -> None:
        self.assertEqual(check_isolation(sqlite_workshop(), PROJECT, WORKSHOP), [])

    def test_default_rejects_an_explicit_url_even_if_blank(self) -> None:
        for value in ("", "postgres://storage@external/storage"):
            candidate = changed(
                sqlite_workshop(), "services", "projects", "environment", "PRISM3D_STORAGE_DATABASE_URL", to=value
            )
            with self.subTest(value=value):
                self.assertEqual(
                    check_isolation(candidate, PROJECT, WORKSHOP), [Problem(IsolationRule.APP_SOURCE, "projects")]
                )

    def test_only_the_workflow_omission_can_clear_an_inherited_production_url(self) -> None:
        config: object = sqlite_workshop()
        for app in ("prism3d", "workshop-schema"):
            config = changed(
                config,
                "services",
                app,
                "environment",
                to={"WORKFLOW_PROFILE": "without_workflow", "PRISM3D_PRODUCTION_DATABASE_URL": ""},
            )
        config = changed(config, "services", "proxy", "environment", to={"WORKFLOW_PROFILE": "without_workflow"})
        self.assertEqual(check_isolation(config, PROJECT, WITHOUT_WORKFLOW), [])
        self.assertEqual(
            check_isolation(config, PROJECT, WORKSHOP),
            [Problem(IsolationRule.APP_SOURCE, app) for app in ("prism3d", "workshop-schema")],
        )

    def test_default_rejects_diverting_sqlite_onto_network_storage(self) -> None:
        candidate = changed(sqlite_workshop(), "volumes", "prism3d_database", "driver_opts", to={"type": "nfs"})
        self.assertEqual(
            check_isolation(candidate, PROJECT, WORKSHOP),
            [Problem(IsolationRule.LOCAL_DISK, app) for app in ("prism3d", "workshop-schema")],
        )

    def test_mixed_workshop_requires_projects_to_use_a_separate_private_storage_database(self) -> None:
        candidate: object = sqlite_workshop()
        candidate = changed(
            candidate, "networks", "storage_database", to={"name": f"{PROJECT}_storage_database", "internal": True}
        )
        candidate = changed(candidate, "volumes", "storage_data", to={"name": f"{PROJECT}_storage_data"})
        candidate = changed(
            candidate, "services", "storage-postgres", to=postgres("storage", "storage_data", "storage_database")
        )
        candidate = changed(
            candidate, "services", "projects", "networks", to={"default": None, "storage_database": None}
        )
        candidate = changed(
            candidate,
            "services",
            "projects",
            "environment",
            "PRISM3D_STORAGE_DATABASE_URL",
            to="postgres://storage@storage-postgres/storage",
        )
        self.assertEqual(check_isolation(candidate, PROJECT, MIXED), [])
        wrong = changed(
            candidate,
            "services",
            "projects",
            "environment",
            "DATABASE_URL",
            to="postgres://storage@storage-postgres/storage",
        )
        self.assertEqual(check_isolation(wrong, PROJECT, MIXED), [Problem(IsolationRule.APP_SOURCE, "projects")])


class SQLiteFiles(unittest.TestCase):
    def test_quiesced_volume_copy_includes_uncheckpointed_migrations(self) -> None:
        with TemporaryDirectory() as tempdir:
            root = Path(tempdir)
            volume = root / "database"
            volume.mkdir()
            database = volume / "filament.sqlite3"
            with closing(sqlite3.connect(database)) as conn:
                conn.execute("PRAGMA journal_mode = WAL")
                conn.execute("CREATE TABLE places (id integer)")
                conn.execute("CREATE TABLE spools (id integer)")
                conn.execute("CREATE TABLE _sqlx_migrations (version integer, success integer, checksum blob)")
                conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
                conn.execute("INSERT INTO _sqlx_migrations VALUES (1, 1, ?)", (b"\xcd" * 48,))
                conn.execute("INSERT INTO spools VALUES (1)")
                conn.commit()
                archive = root / "database.tar"
                with tarfile.open(archive, "w") as files:
                    files.add(volume, arcname="database")
                self.assertEqual(copy_sqlite_files(archive, "database", root), {"filament.sqlite3"})
            owner = sqlite_owner(root, MOUNTED)
            self.assertEqual(owner.schema, "_sqlx_migrations\nplaces\nspools")
            self.assertEqual(owner.history, f"1|t|{'cd' * 48}")
            self.assertEqual(check_empty(owner.inventory_counts), [Problem(Rule.INVENTORY_NOT_EMPTY)])

    def test_missing_file_is_not_silently_created(self) -> None:
        with TemporaryDirectory() as tempdir:
            path = Path(tempdir)
            with self.assertRaises(ToolError):
                sqlite_owner(path, MOUNTED)
            self.assertFalse((path / "filament.sqlite3").exists())


class Library(unittest.TestCase):
    def test_sqlite_library_binding_must_match_the_startup_location_and_disk_marker(self) -> None:
        location, marker = UUID(int=1), UUID(int=2)
        with TemporaryDirectory() as tmp, closing(sqlite3.connect(Path(tmp) / STORAGE.file)) as conn:
            conn.executescript("""
                CREATE TABLE _sqlx_migrations (version integer, success integer, checksum blob);
                CREATE TABLE storage_installation (singleton integer, initial_location blob);
                CREATE TABLE storage_locations (id blob, marker blob, name text, root_key text, bucket_binding blob);
            """)
            conn.execute("INSERT INTO storage_installation VALUES (1, ?)", (location.bytes,))
            conn.execute(
                "INSERT INTO storage_locations VALUES (?, ?, 'Workshop Library', 'Workshop Library', NULL)",
                (location.bytes, marker.bytes),
            )
            conn.commit()
            binding = sqlite_owner(Path(tmp), STORAGE).storage_binding
            self.assertEqual(binding, f"{location}|{marker}")
            self.assertEqual(check_library(binding, str(marker), None), [])
            self.assertEqual(check_library(binding, str(location), None), [Problem(Rule.STORAGE_LOCATION)])
            conn.execute("UPDATE storage_locations SET bucket_binding = x'01'")
            conn.commit()
            self.assertEqual(sqlite_owner(Path(tmp), STORAGE).storage_binding, "")

    def test_recreation_cannot_rebind_an_existing_marker_to_a_new_location(self) -> None:
        marker = str(UUID(int=2))
        before = f"{UUID(int=1)}|{marker}"
        after = f"{UUID(int=3)}|{marker}"
        self.assertEqual(check_library(after, marker, before), [Problem(Rule.STORAGE_LOCATION, "binding changed")])


class Arguments(unittest.TestCase):
    def test_no_arguments_builds_the_images(self) -> None:
        self.assertIsNone(images([]))

    def test_three_local_images_are_reused(self) -> None:
        self.assertEqual(
            images(["--images", "prism3d:alpha", "filament:alpha", "projects:alpha"]),
            Images("prism3d:alpha", "filament:alpha", "projects:alpha"),
        )

    def test_any_other_arguments_are_a_usage_error(self) -> None:
        for argv in (["--images", "prism3d:alpha"], ["prism3d:alpha", "filament:alpha"], ["--images", "a", "b"]):
            with self.subTest(argv=argv), self.assertRaises(ValueError):
                images(argv)


class Verification(unittest.TestCase):
    def test_migration_only_startup_prepares_the_workshop_databases_without_a_server(self) -> None:
        sqlite = "workshop-schema\n"
        reduced = sqlite + "filament-postgres\npostgres\nmachines-postgres\n"
        full = reduced + "production-postgres\n"
        self.assertEqual(check_migration_dependencies(WORKSHOP, sqlite), [])
        self.assertEqual(check_migration_dependencies(WITHOUT_PROJECTS, sqlite), [])
        self.assertEqual(check_migration_dependencies(WITHOUT_WORKFLOW, sqlite), [])
        self.assertEqual(check_migration_dependencies(POSTGRES_WORKSHOP, full), [])
        problem = [Problem(Rule.MIGRATION_DEPENDENCIES)]
        self.assertEqual(check_migration_dependencies(WORKSHOP, sqlite + "prism3d\n"), problem)
        self.assertEqual(check_migration_dependencies(POSTGRES_WORKSHOP, reduced), problem)
        self.assertEqual(check_migration_dependencies(POSTGRES_WORKSHOP, full + "projects-postgres\n"), problem)
        self.assertEqual(check_migration_dependencies(WITHOUT_PROJECTS, full), problem)

    def test_a_clean_install_has_an_empty_inventory(self) -> None:
        self.assertEqual(check_empty("0|0\n"), [])
        for counts in ("", "0|1", "1|0"):
            self.assertEqual(check_empty(counts), [Problem(Rule.INVENTORY_NOT_EMPTY)])

    def test_the_owner_query_requires_the_seeded_weights_and_shelf_assignment(self) -> None:
        with closing(sqlite3.connect(":memory:")) as conn:
            conn.executescript("""
                CREATE TABLE places (id, kind, name, column_count, row_count, code);
                CREATE TABLE spools (place_id, starting_weight_grams, remaining_weight_grams, bought_as,
                                     archived_at, removed_at, code);
                INSERT INTO places VALUES (1, 'shelf', 'Recovery shelf', 1, 1, 'A2B');
                INSERT INTO spools VALUES (1, 417, 417, 'spool', NULL, NULL, 'S2345');
            """)
            self.assertEqual(conn.execute(INVENTORY_COUNTS).fetchone(), (1, 1))
            self.assertEqual(conn.execute(SEEDED_LABELS).fetchall(), [("A2B", "S2345")])
            for change in ("place_id = NULL", "starting_weight_grams = 416", "remaining_weight_grams = 0"):
                with self.subTest(change=change):
                    conn.execute(f"UPDATE spools SET {change}")
                    self.assertEqual(conn.execute(SEEDED_LABELS).fetchall(), [])
                    conn.rollback()

    def test_the_inventory_survives_each_stage_with_the_same_labels(self) -> None:
        self.assertEqual(check_inventory("1|1\n", "A2B|S2345", None), [])
        self.assertEqual(check_inventory("1|1\n", "A2B|S2345", "A2B|S2345"), [])

    def test_lost_inventory_and_reassigned_labels_are_reported(self) -> None:
        for counts, labels in (("0|0", ""), ("1|1", ""), ("1|1", "A2B|S23"), ("1|2", "A2B|S2345")):
            with self.subTest(counts=counts, labels=labels):
                self.assertEqual(check_inventory(counts, labels, None), [Problem(Rule.INVENTORY_CHANGED)])
        self.assertEqual(check_inventory("1|1", "A2B|S9999", "A2B|S2345"), [Problem(Rule.LABELS_CHANGED)])

    def test_filament_must_exit_one_for_the_stated_reason(self) -> None:
        self.assertEqual(
            check_refusal(1, "Error: FILAMENT_MODE must be bundled or standalone", "invalid", "FILAMENT_MODE must be"),
            [],
        )

    def test_a_timeout_or_another_failure_is_not_a_refusal(self) -> None:
        reason = "database migration failed: migration"
        cases = [(124, f"{reason} 3 was previously applied"), (1, "connection refused"), (0, reason)]
        for status, said in cases:
            with self.subTest(status=status):
                self.assertEqual(
                    check_refusal(status, said, "bundled", reason), [Problem(Rule.START_ACCEPTED, "bundled")]
                )


class WorkshopRecovery(unittest.TestCase):
    def test_only_an_omitted_workflow_can_return_not_found_for_the_queue(self) -> None:
        def proxy(path: str, *_options: str) -> str:
            return {"/login": "200", "/api/production/queue": "404"}.get(path, "401")

        with TemporaryDirectory() as tmp:
            reduced = Run(WITHOUT_WORKFLOW, "unix:///test", Path(tmp))
            with patch.object(reduced, "proxy", side_effect=proxy) as requests:
                reduced.verify_routes()
                self.assertIn("/api/production/queue", {call.args[0] for call in requests.call_args_list})
            full = Run(WORKSHOP, "unix:///test", Path(tmp))
            with patch.object(full, "proxy", side_effect=proxy), self.assertRaises(ToolError):
                full.verify_routes()

    def test_standalone_restore_compares_labels_with_the_original_owner_data(self) -> None:
        with TemporaryDirectory() as tmp:
            run = Run(POSTGRES_STANDALONE, "unix:///test", Path(tmp))
            rows = {INVENTORY_COUNTS: "1|1\n", SEEDED_LABELS: "A2B|S2345\n"}

            def psql(db: object, query: str) -> str:
                self.assertEqual(db, POSTGRES_STANDALONE.inventory)
                return rows[query]

            with (
                patch.object(run, "verify_postgres"),
                patch.object(run, "verify_routes"),
                patch.object(run, "installation"),
                patch.object(run, "psql", side_effect=psql),
            ):
                run.verify_data("seed")
                run.verify_data("recreate")
                rows[SEEDED_LABELS] = "A2B|S9999\n"
                with self.assertRaises(ToolError):
                    run.verify_data("restore")

    def test_starting_the_app_is_gated_on_all_mounted_schemas(self) -> None:
        self.assertTrue(self.start_workshop())

    def test_a_failed_schema_container_blocks_application_startup(self) -> None:
        with self.assertRaises(ToolError):
            self.start_workshop(exit_status="1")

    def test_an_unmigrated_filament_database_stops_the_app_from_starting(self) -> None:
        with self.assertRaises(ToolError):
            self.start_workshop(unmigrated="filament-postgres")

    def test_an_unmigrated_machines_database_stops_the_app_from_starting(self) -> None:
        with self.assertRaises(ToolError):
            self.start_workshop(unmigrated=MACHINES.service)

    def test_an_unmigrated_production_database_stops_the_app_from_starting(self) -> None:
        with self.assertRaises(ToolError):
            self.start_workshop(unmigrated="production-postgres")

    def start_workshop(self, *, unmigrated: str = "", exit_status: str = "0") -> bool:
        apps_started = False
        checked: set[str] = set()
        stores = {db.service: db.name for db in POSTGRES_WORKSHOP.schema_databases}

        def compose(*args: str, stdin: str | None = None) -> str:
            nonlocal apps_started
            self.assertIsNone(stdin)
            if args == ("ps", "--all", "--quiet", "workshop-schema"):
                return "finished-container"
            if args == ("ps", "--all", "--services"):
                return "\n".join(POSTGRES_WORKSHOP.services if apps_started else {*stores, "workshop-schema"})
            if args[:3] == ("exec", "-T", "projects"):
                self.assertTrue(apps_started)
                self.assertEqual(args[-1], "/var/lib/project-storage/slices/.prism3d-storage")
                return ""
            if args[:2] == ("exec", "-T"):
                service = args[2]
                if args[-1].startswith("SELECT version,"):
                    count = MIGRATION_COUNTS[stores[service]]
                    return "".join(f"{version}|t|{'a' * 96}\n" for version in range(1, count + 1))
                checked.add(service)
                return "" if service == unmigrated else "\n".join(OWNER_TABLES[stores[service]] | {"_sqlx_migrations"})
            if args[0] == "up" and "workshop-schema" not in args:
                self.assertEqual(checked, {HOST.service, MACHINES.service, "filament-postgres", "production-postgres"})
                apps_started = True
            return ""

        with TemporaryDirectory() as tmp:
            project = Run(POSTGRES_WORKSHOP, "unix:///test", Path(tmp))
            with (
                patch.object(project, "do", side_effect=compose),
                patch.object(project, "engine", return_value=exit_status) as engine,
                patch.object(project, "verify_files", return_value={}),
            ):
                try:
                    project.clean_install()
                finally:
                    engine.assert_called_once_with("wait", "finished-container")
        return apps_started


if __name__ == "__main__":
    unittest.main()
