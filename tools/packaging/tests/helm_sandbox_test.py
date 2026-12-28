import json
import unittest
from pathlib import Path
from unittest.mock import patch
from urllib.parse import urlsplit

from tools.packaging.checks import Problem
from tools.packaging.helm_sandbox import (
    FILAMENT,
    Cluster,
    Images,
    Rule,
    check_images,
    check_inventory,
    databases,
    images,
    platform,
    values,
)
from tools.process import ToolError

LOCAL = Images("prism3d:alpha", "filament:alpha", "projects:alpha")


class Arguments(unittest.TestCase):
    def test_a_cluster_is_created_only_when_asked_with_all_three_images(self) -> None:
        self.assertEqual(images(["--create-kind", "prism3d:alpha", "filament:alpha", "projects:alpha"]), LOCAL)

    def test_anything_else_is_a_usage_error(self) -> None:
        for argv in ([], ["prism3d:alpha", "filament:alpha", "projects:alpha"], ["--create-kind", "prism3d:alpha"]):
            with self.subTest(argv=argv), self.assertRaises(ValueError):
                images(argv)

    def test_explicit_local_tags_are_accepted(self) -> None:
        self.assertEqual(check_images(LOCAL), [])

    def test_latest_empty_and_untagged_images_are_refused_by_name(self) -> None:
        self.assertEqual(
            check_images(Images("prism3d:latest", "filament:", "projects")),
            [
                Problem(Rule.NOT_EXPLICIT, "prism3d:latest"),
                Problem(Rule.NOT_EXPLICIT, "filament:"),
                Problem(Rule.MISSING_TAG, "projects"),
            ],
        )
        self.assertEqual(check_images(Images("", "filament:alpha", "projects:alpha")), [Problem(Rule.NOT_EXPLICIT, "")])

    def test_a_registry_port_is_not_a_tag(self) -> None:
        local = "localhost:5000/"
        self.assertEqual(
            check_images(Images(local + "prism3d", local + "filament:alpha", local + "projects:latest")),
            [Problem(Rule.MISSING_TAG, local + "prism3d"), Problem(Rule.NOT_EXPLICIT, local + "projects:latest")],
        )

    def test_only_the_local_architecture_is_imported(self) -> None:
        self.assertEqual(platform("aarch64"), "linux/arm64")
        self.assertEqual(platform("arm64"), "linux/arm64")
        self.assertEqual(platform("x86_64"), "linux/amd64")
        with self.assertRaises(ToolError):
            platform("riscv64")


class Install(unittest.TestCase):
    def test_the_workshop_opts_its_restore_fixture_into_postgres_without_a_third_image(self) -> None:
        self.assertEqual(
            values("prism3d", LOCAL),
            "existingSecret=original,settingsKeySecret=settings,publicUrl=https://prism3d.example.org,"
            "image=prism3d:alpha,projects.image=projects:alpha,database.host=postgres,database.machines=postgres,"
            "database.filament=postgres,database.projects=postgres,database.production=postgres",
        )

    def test_standalone_opts_both_restore_fixture_owners_into_postgres(self) -> None:
        self.assertEqual(
            values("filament", LOCAL),
            "existingSecret=original,settingsKeySecret=settings,publicUrl=https://filament.example.org,"
            "image=filament:alpha,database.host=postgres,database.filament=postgres",
        )

    def test_workshop_restore_targets_only_the_filament_release(self) -> None:
        cluster = Cluster("test", Path(), {})
        with (
            patch("tools.packaging.helm_sandbox.secrets.token_hex", side_effect=map(str, range(1, 12))),
            patch("tools.packaging.helm_sandbox.secrets.token_bytes", return_value=b"0" * 32),
            patch.object(cluster, "secret") as write,
        ):
            cluster.credentials("prism3d")
        secrets = {name: content for (_, name, _, content), _ in write.call_args_list}
        for phase in ("original", "restored"):
            with self.subTest(phase=phase):
                env = dict(line.split("=", 1) for line in secrets[phase].splitlines())
                assert len(databases("prism3d")) == 5
                passwords: set[str | None] = set()
                for db in databases("prism3d"):
                    store = urlsplit(env[db.key])
                    destination = phase if db.name == "filament" else "original"
                    self.assertEqual(f"{store.hostname}{store.path}", db.address(destination))
                    self.assertEqual(store.username, db.name)
                    self.assertEqual(store.password, secrets[db.secret].splitlines()[0].split("=", 1)[1])
                    passwords.add(store.password)
                self.assertEqual(len(passwords), len(databases("prism3d")))
        original, restored = [
            dict(line.split("=", 1) for line in secrets[phase].splitlines())["PRISM3D_HOST_GRANT_HISTORY"]
            for phase in ("original", "restored")
        ]
        self.assertEqual(original, restored)

    def test_standalone_uses_its_own_namespace_with_host_and_filament_databases(self) -> None:
        cluster = Cluster("test", Path(), {})
        with patch.object(cluster, "secret") as write:
            cluster.credentials("filament")
        self.assertEqual({args[0] for args, _ in write.call_args_list}, {"filament"})
        secrets = {name: content for (_, name, _, content), _ in write.call_args_list}
        self.assertEqual(secrets.keys(), {"original", "restored", "db", "filament-db", "settings"})
        env = dict(line.split("=", 1) for line in secrets["restored"].splitlines())
        self.assertEqual(env.keys(), {"DATABASE_URL", "PRISM3D_FILAMENT_DATABASE_URL", "PRISM3D_SESSION_KEY"})
        host, filament = urlsplit(env["DATABASE_URL"]), urlsplit(env["PRISM3D_FILAMENT_DATABASE_URL"])
        self.assertEqual((host.hostname, host.username, host.path), ("db-original", "prism3d", "/prism3d"))
        self.assertEqual(
            (filament.hostname, filament.username, filament.path), ("db-filament-restored", "filament", "/filament")
        )


class Ingress(unittest.TestCase):
    def test_inventory_probe_requires_only_the_seeded_dryer_in_the_owner_database(self) -> None:
        dryer = "dryer|Recovery dryer|0\n"
        self.assertEqual(check_inventory(dryer), [])
        for rows in ("", "shelf|Recovery dryer|0", dryer * 2, "dryer|Recovery dryer|1"):
            with self.subTest(rows=rows):
                self.assertEqual(check_inventory(rows), [Problem(Rule.INVENTORY)])

    def test_the_original_dryer_cannot_mask_an_empty_restored_database(self) -> None:
        cluster = Cluster("test", Path(), {})

        def psql(product: str, database: object, phase: str, *_options: str) -> str:
            self.assertEqual((product, database), ("filament", FILAMENT))
            return "dryer|Recovery dryer|0\n" if phase == "original" else ""

        with (
            patch.object(cluster, "kubectl"),
            patch.object(cluster, "psql", side_effect=psql),
            patch("tools.packaging.helm_sandbox.verify_ingress"),
        ):
            cluster.probe("filament", "deployment/filament-test", "original")
            with self.assertRaises(ToolError):
                cluster.probe("filament", "deployment/filament-test", "restored")

    def test_projects_is_held_while_filament_is_probed_then_released(self) -> None:
        cluster = Cluster("test", Path(), {})
        held: set[str] = set()
        probes = []

        def kubectl(namespace: str, *args: str) -> None:
            self.assertEqual(namespace, "prism3d")
            if args[0] == "patch":
                patch_spec = json.loads(args[-1])
                held.update(container["name"] for container in patch_spec["spec"]["template"]["spec"]["containers"])
            if args[0] == "exec" and args[-2:] == ("touch", "/tmp/start"):
                held.remove(args[args.index("-c") + 1])

        def probe(product: str, workload: str, phase: str) -> None:
            probes.append((product, workload, phase, set(held)))

        with (
            patch.object(cluster, "kubectl", side_effect=kubectl),
            patch.object(cluster, "probe", side_effect=probe),
        ):
            cluster.check_ingress("prism3d-test-0")
        self.assertEqual(
            probes,
            [("prism3d", "prism3d-test-0", "restored", {"projects"}), ("prism3d", "prism3d-test-0", "restored", set())],
        )


if __name__ == "__main__":
    unittest.main()
