"""Check fresh install, restart and owner-selective restore of the Compose packages.

Exercises new, isolated Compose projects, not a running installation. Use --images only for local
builds of this checkout's prism3d, filament and projects targets.
"""

import base64
import json
import os
import re
import secrets
import shutil
import sqlite3
import sys
import tarfile
import tempfile
from collections.abc import Sequence
from contextlib import closing
from dataclasses import dataclass
from enum import Enum
from pathlib import Path, PurePosixPath
from uuid import UUID

from tools.packaging.checks import (
    STATUS,
    Findings,
    Problem,
    check_http,
    exit_on_signals,
    read_into,
    require,
    verify_ingress,
    write_from,
)
from tools.packaging.owner_schema import (
    HISTORY_QUERY,
    SCHEMA_QUERY,
    SQLITE_HISTORY_QUERY,
    SQLITE_SCHEMA_QUERY,
    check_history,
    check_schema,
)
from tools.packaging.recovery_layout import (
    MACHINES,
    MIXED,
    POSTGRES_STANDALONE,
    POSTGRES_WORKSHOP,
    PRODUCTION,
    PROJECT_STORES,
    PROJECTS,
    SETTINGS_KEY_FILE,
    STANDALONE,
    STORAGE,
    STORAGE_DIR,
    WITHOUT_PROJECTS,
    WITHOUT_WORKFLOW,
    WORKSHOP,
    Database,
    IsolationRule,
    Package,
    check_isolation,
)
from tools.process import ROOT, ToolError, exit_status, output, run

USAGE = "Usage: python3 -m tools.packaging.recovery [--images PRISM3D_IMAGE FILAMENT_IMAGE PROJECTS_IMAGE]"
PRIVATE = """services:
  proxy:
    ports: !reset []
networks:
  default:
    internal: true
"""
INVENTORY = """WITH shelf AS (
  INSERT INTO places (id, kind, name, column_count, row_count)
  VALUES (gen_random_uuid(), 'shelf', 'Recovery shelf', 1, 1)
  RETURNING id
)
INSERT INTO spools (id, place_id, starting_weight_grams, remaining_weight_grams, bought_as)
SELECT gen_random_uuid(), id, 417, 417, 'spool' FROM shelf;
"""
INVENTORY_COUNTS = "SELECT (SELECT count(*) FROM places), (SELECT count(*) FROM spools)"
SEEDED_LABELS = """SELECT p.code, s.code FROM places p JOIN spools s ON s.place_id = p.id
WHERE p.kind = 'shelf' AND p.name = 'Recovery shelf' AND p.column_count = 1 AND p.row_count = 1
AND s.starting_weight_grams = 417 AND s.remaining_weight_grams = 417 AND s.bought_as = 'spool'
AND s.archived_at IS NULL AND s.removed_at IS NULL"""
DISCOVER_PROFILE = "2f3ff858-f3d6-41d9-95ad-f843b41c5edb"
QUEUE_REQUEST = "749820b3-c6a2-4860-9385-b0b95725f4ae"
QUEUE_FIXTURE = f"""WITH demand AS (
  INSERT INTO submissions (submitter, grant_revision, submission_key)
  VALUES (gen_random_uuid(), gen_random_uuid(), gen_random_uuid()) RETURNING id
)
INSERT INTO plate_requests (id, submission_id, artifact_id, copies, requirements)
SELECT '{QUEUE_REQUEST}', id, gen_random_uuid(), 2, '{{"format":"gcode"}}' FROM demand;
"""
STORAGE_BINDING = """SELECT location.id, location.marker FROM storage_installation installation
JOIN storage_locations location ON installation.initial_location = location.id
WHERE installation.singleton = 1 AND location.name = 'Workshop Library'
AND location.root_key = 'Workshop Library' AND location.bucket_binding IS NULL
AND (SELECT count(*) FROM storage_locations) = 1"""


class Rule(Enum):
    REUSED = "refusing to reuse an existing project"
    MIGRATION_DEPENDENCIES = "migration-only startup must start only workshop-schema and the databases it migrates"
    MIGRATION_EXIT = "the one-shot schema container must exit successfully"
    QUEUE_CHANGED = "missing or changed Production queue request"
    INVENTORY_NOT_EMPTY = "expected an empty inventory"
    INVENTORY_CHANGED = "missing or changed inventory"
    LABELS_CHANGED = "inventory labels changed"
    DISCOVER_CHANGED = "Projects did not retain the saved Discover profile"
    START_ACCEPTED = "expected startup to fail for the stated reason"
    RESTORE_SELECTION = "only the selected database may change during restore"
    SHARED_BASELINE = "standalone and bundled Filament must apply the same baseline"
    LOCAL_FILES = "wrong set of persistent SQLite files"
    INSTALLATION_KEYS = "the configured session key and existing settings key must survive recreation"
    STORAGE_LOCATION = "the same default managed Library must remain available with its on-disk marker"
    RECREATION = "cold recreation must replace containers and retain the same SQLite files"


@dataclass(frozen=True)
class Images:
    workshop: str
    filament: str
    projects: str


def images(argv: Sequence[str]) -> Images | None:
    """No arguments builds the images. `--images` reuses three local ones."""
    if not argv:
        return None
    if len(argv) == 4 and argv[0] == "--images":
        return Images(argv[1], argv[2], argv[3])
    raise ValueError(USAGE)


def check_unused(*listings: str) -> list[Problem]:
    """Containers, volumes, networks and images under this project's name must not exist yet."""
    found = Findings()
    found.expect(Rule.REUSED, not "".join(listing.strip() for listing in listings))
    return found.problems


def check_empty(counts: str) -> list[Problem]:
    found = Findings()
    found.expect(Rule.INVENTORY_NOT_EMPTY, counts.splitlines() == ["0|0"])
    return found.problems


def check_inventory(counts: str, labels: str, original: str | None) -> list[Problem]:
    found = Findings()
    valid = counts.splitlines() == ["1|1"] and re.fullmatch(r"[A-HJKMNP-Z2-9]{3}\|[A-HJKMNP-Z2-9]{5}", labels)
    found.expect(Rule.INVENTORY_CHANGED, valid)
    found.expect(Rule.LABELS_CHANGED, not valid or original is None or labels == original)
    return found.problems


def check_refusal(status: int, said: str, subject: str, reason: str) -> list[Problem]:
    """A timeout, a Compose error or another startup failure is not a pass."""
    found = Findings()
    found.expect(Rule.START_ACCEPTED, status == 1 and reason in said, subject)
    return found.problems


def check_migration_dependencies(package: Package, services: str) -> list[Problem]:
    found = Findings()
    expected = {"workshop-schema", *(db.service for db in package.schema_databases if db in package.postgres)}
    found.expect(Rule.MIGRATION_DEPENDENCIES, set(services.splitlines()) == expected)
    return found.problems


def copy_sqlite_files(archive: Path, name: str, destination: Path) -> set[str]:
    """Read the stopped container's database directory, including uncheckpointed WALs."""
    databases = set()
    with tarfile.open(archive) as files:
        for entry in files:
            path = PurePosixPath(entry.name)
            if path.parent != PurePosixPath(name) or not path.name.endswith((".sqlite3", ".sqlite3-wal")):
                continue
            if not entry.isfile():
                raise ToolError(f"expected a regular SQLite file: {entry.name}")
            source = files.extractfile(entry)
            assert source is not None
            with source, (destination / path.name).open("wb") as copy:
                shutil.copyfileobj(source, copy)
            databases.add(path.name.removesuffix("-wal"))
    return databases


@dataclass(frozen=True)
class SQLiteOwner:
    schema: str
    history: str
    inventory_counts: str = ""
    storage_binding: str = ""


def sqlite_owner(directory: Path, db: Database) -> SQLiteOwner:
    path = directory / db.file
    try:
        with closing(sqlite3.connect(f"{path.as_uri()}?mode=ro", uri=True)) as connection:
            schema = "\n".join(row[0] for row in connection.execute(SQLITE_SCHEMA_QUERY))
            history = "\n".join("|".join(map(str, row)) for row in connection.execute(SQLITE_HISTORY_QUERY))
            if db.name == "filament":
                counts = connection.execute(INVENTORY_COUNTS).fetchone()
                return SQLiteOwner(schema, history, inventory_counts="|".join(map(str, counts)))
            if db == STORAGE:
                binding = "\n".join(
                    f"{UUID(bytes=location)}|{UUID(bytes=marker)}"
                    for location, marker in connection.execute(STORAGE_BINDING)
                )
                return SQLiteOwner(schema, history, storage_binding=binding)
            return SQLiteOwner(schema, history)
    except (sqlite3.Error, ValueError) as error:
        raise ToolError(f"{db.name}: could not read {db.file}: {error}") from error


@dataclass(frozen=True)
class LocalInstallation:
    """Stable on-disk state observed after startup."""

    settings_key: str
    marker: str | None


def is_uuid(value: str | None) -> bool:
    try:
        return value is not None and UUID(value).int != 0
    except ValueError:
        return False


def check_library(binding: str, marker: str | None, original: str | None) -> list[Problem]:
    location, _, saved_marker = binding.partition("|")
    found = Findings()
    found.expect(Rule.STORAGE_LOCATION, is_uuid(location) and is_uuid(marker) and saved_marker == marker)
    found.expect(Rule.STORAGE_LOCATION, original is None or binding == original, "binding changed")
    return found.problems


class Run:
    """One package in its own disposable Compose project."""

    def __init__(self, package: Package, endpoint: str, tmp: Path) -> None:
        self.package = package
        self.project = f"prism3d-check-{package.name}-{secrets.token_hex(12)}"
        self.tmp = tmp
        self.original_labels: str | None = None
        self.original_library: str | None = None
        session = base64.b64encode(secrets.token_bytes(32)).decode()
        # Use the local engine, not ambient Compose profiles, providers, keys or URLs.
        self.env = {
            "PATH": os.environ["PATH"],
            "HOME": os.environ["HOME"],
            "TMPDIR": os.environ.get("TMPDIR", "/tmp"),
            "DOCKER_HOST": endpoint,
            "FILAMENT_STANDALONE_SESSION_KEY": session,
            "PRISM3D_SESSION_KEY": session,
        }
        (tmp / "private.yaml").write_text(PRIVATE)

    def compose(self, *arguments: str) -> list[str | Path]:
        files = [part for name in self.package.files for part in ("-f", name)]
        private = self.tmp / "private.yaml"
        return ["docker", "compose", "--env-file", "/dev/null", "-p", self.project, *files, "-f", private, *arguments]

    def do(self, *arguments: str, stdin: str | None = None) -> str:
        return run(self.compose(*arguments), cwd=ROOT, env=self.env, stdin=stdin, capture=True).stdout

    def engine(self, *arguments: str) -> str:
        return output(["docker", *arguments], cwd=ROOT, env=self.env)

    def postgres(self, db: Database, tool: str) -> tuple[str, ...]:
        return ("exec", "-T", db.service, tool, "-U", db.name)

    def psql(self, db: Database, sql: str, *, name: str | None = None) -> str:
        return self.do(*self.postgres(db, "psql"), "-XqAt", "-v", "ON_ERROR_STOP=1", "-d", name or db.name, "-c", sql)

    def preflight(self) -> None:
        config = json.loads(self.do("config", "--format", "json"))
        require(self.package.name, check_isolation(config, self.project, self.package))
        require(
            self.project,
            check_unused(
                self.do("ps", "-aq"),
                self.engine("volume", "ls", "-q", "--filter", f"name=^{self.project}_"),
                self.engine("network", "ls", "-q", "--filter", f"name=^{self.project}_"),
                self.engine("image", "ls", "-q", "--filter", f"reference={self.project}-*"),
            ),
        )

    def up(self, *options: str) -> None:
        self.do("up", "--no-build", *options, "-d", "--wait", "--wait-timeout", "120")
        if PROJECTS in self.package.databases:
            # Projects is ready independently. Slicer mounts its private area
            # only after migration; wait for that marker, not an authenticated API.
            wait = ("timeout", "90", "sh", "-ec", 'until test -s "$1"; do sleep 1; done', "--")
            self.do("exec", "-T", "projects", *wait, str(STORAGE_DIR / "slices/.prism3d-storage"))

    def migrate_workshop(self) -> None:
        self.do("up", "--no-build", "-d", "workshop-schema")
        # Compose wait may only select running containers. SQLite init can
        # already have exited by then; Docker wait handles either state by ID.
        container = self.do("ps", "--all", "--quiet", "workshop-schema").strip()
        status = self.engine("wait", container).strip() if container else "no schema container"
        require(self.package.name, [] if status == "0" else [Problem(Rule.MIGRATION_EXIT, status)])

    def clean_install(self) -> None:
        if self.package.schema_databases:
            self.migrate_workshop()
            services = self.do("ps", "--all", "--services")
            require(self.package.name, check_migration_dependencies(self.package, services))
            self.verify_postgres("migration-only startup", self.package.schema_databases)
            self.verify_files(
                "migration-only startup", "workshop-schema", self.package.database_dir, self.package.schema_databases
            )
        self.up()
        require(
            self.package.name,
            []
            if set(self.do("ps", "--all", "--services").splitlines()) == self.package.services
            else [Problem(IsolationRule.SERVICES)],
        )

    def stop_apps(self) -> None:
        stores = {db.service for db in self.package.postgres}
        self.do("stop", "-t", "5", *sorted(self.package.services - stores))

    def database_ids(self) -> dict[Database, str]:
        """Database OIDs are independent of the data in a dump."""
        sql = "SELECT oid FROM pg_database WHERE datname = current_database()"
        return {db: self.psql(db, sql).strip() for db in self.package.postgres}

    def restore(self, db: Database) -> None:
        dump = self.tmp / f"{db.service}.dump"
        write_from(self.compose(*self.postgres(db, "pg_dump"), "-Fc", db.name), dump, self.env)
        self.psql(db, f"ALTER DATABASE {db.name} RENAME TO before_restore", name="postgres")
        self.psql(db, f"CREATE DATABASE {db.name} TEMPLATE template0", name="postgres")
        restore = self.compose(*self.postgres(db, "pg_restore"), "-d", db.name, "--exit-on-error")
        read_into(restore, dump, self.env)

    def curl(self, service: str, address: str, *options: str) -> str:
        command = ("exec", "-T", service, "curl", "-q", "--noproxy", "*", "-sS", "--max-time", "10")
        return self.do(*command, *options, f"http://{address}")

    def proxy(self, path: str, *options: str) -> str:
        return self.curl(self.package.app, f"proxy:{self.package.port}{path}", *options)

    def verify_routes(self) -> None:
        package = self.package
        verify_ingress(package.name, self.proxy, workshop=package.workshop, workflow=PRODUCTION in package.databases)
        if package.workshop and PROJECTS not in package.databases:
            document = self.curl("prism3d", "127.0.0.1:8080/_prism3d/release/projects", *STATUS)
            require(package.name, check_http("omitted Projects document", document, 404))

    def verify_postgres(self, stage: str, databases: Sequence[Database]) -> None:
        for db in databases:
            if db not in self.package.postgres:
                continue
            label = f"{self.package.name} after {stage}"
            require(label, check_schema(db.name, self.psql(db, SCHEMA_QUERY)))
            require(label, check_history(db.name, self.psql(db, HISTORY_QUERY)))

    def verify_files(
        self,
        stage: str,
        service: str,
        directory: PurePosixPath,
        databases: Sequence[Database],
        marker: str | None = None,
    ) -> dict[Database, str]:
        label = f"{self.package.name} after {stage}"
        expected = {db.file: db for db in databases if db not in self.package.postgres}
        with tempfile.TemporaryDirectory(dir=self.tmp) as work:
            path = Path(work)
            archive = path / "databases.tar"
            write_from(self.compose("cp", f"{service}:{directory}", "-"), archive, self.env)
            present = copy_sqlite_files(archive, directory.name, path)
            found = Findings()
            found.expect(Rule.LOCAL_FILES, present == expected.keys(), f"{directory}: {sorted(present)}")
            require(label, found.problems)
            histories = {}
            for db in expected.values():
                owner = sqlite_owner(path, db)
                require(label, check_schema(db.name, owner.schema))
                require(label, check_history(db.name, owner.history))
                if db == self.package.inventory:
                    require(label, check_empty(owner.inventory_counts))
                if db == STORAGE:
                    self.verify_library(label, owner.storage_binding, marker)
                histories[db] = owner.history
            return histories

    def verify_data(self, stage: str, *, fresh: bool = False) -> LocalInstallation:
        label = f"{self.package.name} after {stage}"
        self.verify_postgres(stage, self.package.databases)
        found = Findings()
        if PROJECTS in self.package.postgres:
            profiles = self.psql(PROJECTS, "select profile_id from discover_settings").splitlines()
            found.expect(Rule.DISCOVER_CHANGED, profiles == ([] if fresh else [DISCOVER_PROFILE]))
        if PRODUCTION in self.package.postgres:
            queue = self.psql(PRODUCTION, "select id, copies from plate_requests").splitlines()
            found.expect(Rule.QUEUE_CHANGED, queue == ([] if fresh else [f"{QUEUE_REQUEST}|2"]))
        require(label, found.problems)
        self.verify_routes()
        inventory = self.package.inventory
        if inventory in self.package.postgres:
            counts = self.psql(inventory, INVENTORY_COUNTS)
            if fresh:
                require(label, check_empty(counts))
            else:
                labels = self.psql(inventory, SEEDED_LABELS).strip()
                require(label, check_inventory(counts, labels, self.original_labels))
                self.original_labels = labels
        return self.installation(label)

    def verify_library(self, label: str, binding: str, marker: str | None) -> None:
        require(label, check_library(binding, marker, self.original_library))
        self.original_library = binding

    def installation(self, label: str) -> LocalInstallation:
        found = Findings()
        session = self.do("exec", "-T", self.package.app, "printenv", "PRISM3D_SESSION_KEY").strip()
        found.expect(Rule.INSTALLATION_KEYS, session == self.env["PRISM3D_SESSION_KEY"], self.package.app)
        settings = ""
        if self.package.workshop:
            settings = self.do("exec", "-T", "prism3d", "cat", SETTINGS_KEY_FILE).strip()
            found.expect(Rule.INSTALLATION_KEYS, re.fullmatch(r"[0-9a-f]{64}", settings), SETTINGS_KEY_FILE)
        marker = None
        if PROJECTS in self.package.databases:
            marker = self.do("exec", "-T", "projects", "cat", str(STORAGE_DIR / "library/.prism3d-storage")).strip()
            if STORAGE in self.package.postgres:
                self.verify_library(label, self.psql(STORAGE, STORAGE_BINDING).strip(), marker)
        require(label, found.problems)
        return LocalInstallation(settings, marker)

    def seed(self) -> None:
        self.psql(self.package.inventory, INVENTORY)
        if PROJECTS in self.package.postgres:
            self.psql(PROJECTS, f"insert into discover_settings (profile_id) values ('{DISCOVER_PROFILE}')")
        if PRODUCTION in self.package.postgres:
            self.psql(PRODUCTION, QUEUE_FIXTURE)

    def verify_invalid_url(self, service: str, db: Database, *command: str) -> None:
        result = run(
            self.compose(
                "run",
                "--rm",
                "-T",
                "--no-deps",
                "--entrypoint",
                "env",
                service,
                f"{db.key}=not-postgres",
                "timeout",
                "45",
                *command,
            ),
            cwd=ROOT,
            env=self.env,
            capture=True,
            check=False,
        )
        require(
            self.package.name,
            check_refusal(
                result.returncode,
                result.stdout + result.stderr,
                f"{service} with invalid {db.name} URL",
                f"{db.key} must be a PostgreSQL connection URL",
            ),
        )

    def prepare_images(self, local: Images | None) -> None:
        if local is None:
            self.do("build")
            return
        sources = {
            "prism3d": local.workshop,
            "workshop-schema": local.workshop,
            "projects": local.projects,
            "filament": local.filament,
        }
        for service in sorted(self.package.services & sources.keys()):
            self.engine("tag", "--", sources[service], f"{self.project}-{service}")

    def owner_file_histories(self, stage: str, installation: LocalInstallation) -> dict[Database, str]:
        package = self.package
        app_stores = [db for db in package.databases if db not in PROJECT_STORES]
        histories = self.verify_files(stage, package.app, package.database_dir, app_stores)
        if PROJECTS in package.databases:
            histories.update(self.verify_files(stage, "projects", STORAGE_DIR, PROJECT_STORES, installation.marker))
        return histories

    def sqlite_file_ids(self) -> dict[str, str]:
        """An empty but freshly recreated database is not a persistence proof."""
        ids = {}
        for service in (self.package.app, "projects"):
            directory = STORAGE_DIR if service == "projects" else self.package.database_dir
            paths = [
                str(directory / db.file)
                for db in self.package.databases
                if db not in self.package.postgres and service == self.package.consumers(db)[0]
            ]
            if paths:
                ids[service] = self.do("exec", "-T", service, "stat", "-c", "%i", *paths)
        return ids

    def exercise(self) -> str:
        package = self.package
        print(f"{package.name}: fresh install", flush=True)
        self.clean_install()
        initial = self.verify_data("fresh install", fresh=True)
        if package.postgres == package.databases:
            self.owner_file_histories("Postgres fresh install", initial)
            self.exercise_recovery(initial)
            return self.psql(package.inventory, HISTORY_QUERY).strip()

        files = self.sqlite_file_ids()
        container = self.do("ps", "-q", package.app).strip()
        self.stop_apps()
        histories = self.owner_file_histories("SQLite fresh install", initial)
        if package == WORKSHOP:
            self.verify_invalid_url("workshop-schema", MACHINES, "prism3d", "migrate")
            self.verify_invalid_url("prism3d", MACHINES, "prism3d")
            self.verify_invalid_url("projects", PROJECTS, "project-service")
            self.verify_invalid_url("projects", STORAGE, "project-service")
        if package in (WORKSHOP, STANDALONE, MIXED):
            print(f"{package.name}: cold recreation with retained volumes", flush=True)
            self.up("--force-recreate")
            after = self.verify_data("SQLite recreation", fresh=True)
            current = self.do("ps", "-q", package.app).strip()
            found = Findings()
            found.expect(Rule.RECREATION, container and current and current != container, "application container")
            found.expect(Rule.RECREATION, files == self.sqlite_file_ids(), "SQLite file IDs")
            require(package.name, found.problems)
            self.verify_installation_retained(initial, after)
            self.stop_apps()
            recreated = self.owner_file_histories("SQLite recreation", after)
            require(package.name, [] if histories == recreated else [Problem(Rule.RECREATION)])
        return histories[package.inventory]

    def verify_installation_retained(self, before: LocalInstallation, after: LocalInstallation) -> None:
        found = Findings()
        found.expect(Rule.INSTALLATION_KEYS, before.settings_key == after.settings_key)
        found.expect(Rule.STORAGE_LOCATION, before.marker == after.marker)
        require(self.package.name, found.problems)

    def exercise_recovery(self, initial: LocalInstallation) -> None:
        self.seed()
        self.verify_data("inserting current-schema fixtures")
        print(f"{self.package.name}: recreating containers with retained volumes", flush=True)
        self.up("--force-recreate")
        self.verify_installation_retained(initial, self.verify_data("recreate"))

        print(f"{self.package.name}: restoring Filament alone into an empty database", flush=True)
        self.stop_apps()
        before = self.database_ids()
        self.restore(self.package.inventory)
        self.up()
        after = self.database_ids()
        changed = {db for db in before if after[db] != before[db]}
        require(self.package.name, [] if changed == {self.package.inventory} else [Problem(Rule.RESTORE_SELECTION)])
        self.verify_installation_retained(initial, self.verify_data("Filament-only restore"))

    def check(self, local: Images | None) -> str:
        print(f"{self.project}: checking isolation", flush=True)
        self.preflight()
        try:
            self.prepare_images(local)
            return self.exercise()
        except ToolError:
            run(self.compose("ps", "--all"), cwd=ROOT, env=self.env, check=False)
            run(self.compose("logs", "--tail", "40"), cwd=ROOT, env=self.env, check=False)
            raise
        finally:
            down = run(self.compose("down", "-v", "--rmi", "local", "-t", "5"), cwd=ROOT, env=self.env, check=False)
            if down.returncode != 0 and sys.exc_info()[0] is None:
                raise ToolError(f"{self.package.name}: could not remove {self.project}")


def check(local: Images | None) -> None:
    os.umask(0o077)
    exit_on_signals()
    endpoint = output(["docker", "context", "inspect", "--format", "{{.Endpoints.docker.Host}}"]).strip()
    if not endpoint.startswith("unix://"):
        raise ToolError("Package recovery requires a local Docker socket")
    baselines: dict[bool, str] = {}
    for package in (
        WORKSHOP,
        STANDALONE,
        WITHOUT_WORKFLOW,
        WITHOUT_PROJECTS,
        POSTGRES_WORKSHOP,
        POSTGRES_STANDALONE,
        MIXED,
    ):
        with tempfile.TemporaryDirectory() as tmp:
            history = Run(package, endpoint, Path(tmp)).check(local)
            postgres = package.inventory in package.postgres
            baseline = baselines.setdefault(postgres, history)
            require(package.name, [] if baseline == history else [Problem(Rule.SHARED_BASELINE)])
    print("Workshop profiles and standalone Filament fresh install and recovery checks passed")


def main(argv: Sequence[str]) -> int:
    try:
        local = images(argv)
    except ValueError as usage:
        print(usage, file=sys.stderr)
        return 2
    return exit_status(lambda: check(local))


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
