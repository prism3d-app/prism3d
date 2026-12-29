import os
import unittest
from contextlib import nullcontext
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from tools.ci import actions
from tools.ci import rust_owners as rust
from tools.ci import rust_shards as shards
from tools.ci.tests.rust_owners_test import write_inputs


class Shards(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        packages = rust.workspace_packages()
        cls.targets = rust.plan(packages)
        cls.packages = {package["id"]: package["name"] for package in packages}

    targets: dict[str, list[rust.Target]]
    packages: dict[str, str]

    def test_each_real_cargo_target_is_selected_exactly_once_including_future_integrations(self) -> None:
        for lane in ("filament", "prism3d", "shared"):
            inventory = self.targets[lane]
            added = (inventory[0][0], ("test",), "future")
            inventory = [*inventory, added]
            completed = []
            for cell in shards.cells([lane]):
                flags, expected = shards.build_plan(lane, cell, self.packages, inventory)
                completed.extend(expected)
                selected = {flags[i + 1] for i, flag in enumerate(flags) if flag == "-p"}
                # Both Filament packages stay in scope for feature resolution, even for service-only targets.
                if lane != "shared":
                    self.assertEqual(selected, set(rust.LINT_PACKAGES[lane]))
                self.assertTrue(all(self.packages[target[0]] in selected for target in expected))
                if "--tests" in flags:
                    self.assertCountEqual(expected, [t for t in inventory if self.packages[t[0]] in selected])
                    continue
                integrations = {name for _, kind, name in expected if kind == ("test",)}
                self.assertEqual(
                    [flags[i + 1] for i, flag in enumerate(flags) if flag == "--test"], sorted(integrations)
                )
                self.assertEqual("--lib" in flags, any(kind == ("lib",) for _, kind, _ in expected))
                self.assertEqual("--bins" in flags, any(kind == ("bin",) for _, kind, _ in expected))
            self.assertCountEqual(completed, inventory)

    def test_history_and_imports_run_in_the_lighter_cells(self) -> None:
        for lane, cell, suite in (
            ("prism3d", "prism3d-printers", "history"),
            ("filament", "filament-inventory", "imports"),
        ):
            with self.subTest(suite=suite):
                _, targets = shards.build_plan(lane, cell, self.packages, self.targets[lane])
                self.assertIn(suite, {name for _, kind, name in targets if kind == ("test",)})

    def test_a_stale_split_cannot_silently_start_running_a_different_suite(self) -> None:
        targets = [target for target in self.targets["filament"] if target[2] != "inventory"]
        with self.assertRaisesRegex(rust.PlanError, "inventory"):
            shards.partition("filament", "filament-inventory", targets)
        with (
            patch.dict(shards.GROUPS["prism3d"], {"overlap": {"camera"}}),
            self.assertRaisesRegex(rust.PlanError, "Duplicate.*camera"),
        ):
            shards.partition("prism3d", "prism3d-devices", self.targets["prism3d"])

    def test_each_shard_builds_once_and_keeps_both_engine_passes(self) -> None:
        with (
            patch.object(rust, "instrumented_tests", return_value=nullcontext(({}, {}))) as build,
            patch.object(rust, "job_postgres", return_value=nullcontext({})),
            patch.object(rust, "run_test", return_value=0) as tests,
        ):
            for cell, lane in shards.cells(["filament", "prism3d"]).items():
                with self.subTest(cell=cell):
                    shards.test(cell, Path("rust"))
                    build.assert_called_once()
                    command, expected, directory = build.call_args.args
                    self.assertTrue(expected)
                    self.assertEqual(directory, Path("rust").resolve() / cell)
                    self.assertEqual([call.args[0] for call in tests.call_args_list], [command, command])
                    setting = rust.OWNER_ENGINE_SETTINGS[lane]
                    self.assertEqual(
                        [call.kwargs["env"][setting] for call in tests.call_args_list], ["postgres", "sqlite"]
                    )
                    build.reset_mock()
                    tests.reset_mock()

    def test_only_orca_runs_the_native_proof_with_the_verified_harness(self) -> None:
        binaries = {"/target/slicer_service": ("slicer-service", ("lib",), "slicer_service")}
        with (
            patch.object(rust, "instrumented_tests", return_value=nullcontext(({}, binaries))) as build,
            patch.object(rust, "run_tests") as tests,
            patch.object(rust, "run_orca_proof") as proof,
        ):
            for cell in shards.cells(["shared"]):
                shards.test(cell, Path("rust"))
                if cell == "slicer-orca":
                    tests.assert_not_called()
                    self.assertCountEqual([t[2] for t in build.call_args.args[1]], ["orca_sandbox", "slicer_service"])
                    proof.assert_called_once()
                    self.assertEqual(proof.call_args.args[-1], Path("rust/slicer-orca").resolve())
                    self.assertEqual(proof.call_args.kwargs["library"], Path("/target/slicer_service"))
                else:
                    self.assertEqual(tests.call_args.args[0], "shared")
                    self.assertEqual(tests.call_args.args[1], build.call_args.args[0])
                    proof.assert_not_called()
                proof.reset_mock()
                tests.reset_mock()

    def test_engine_shard_adds_wasm_only_on_pull_requests(self) -> None:
        with (
            patch.dict(os.environ, RUNNER_TEMP="tmp", GITHUB_EVENT_NAME="pull_request"),
            patch.object(actions, "run") as run,
            patch.object(shards, "test") as test,
        ):
            actions.rust_test("slicer-engine")
            test.assert_called_once_with("slicer-engine", Path("tmp/rust"))
            self.assertEqual(run.call_args.args[0][-3:], ["--tests", "--target", "wasm32-unknown-unknown"])
            run.reset_mock()
            actions.rust_test("slicer-service")
            with patch.dict(os.environ, GITHUB_EVENT_NAME="push"):
                actions.rust_test("slicer-engine")
            run.assert_not_called()
            self.assertEqual(test.call_count, 3)

    def test_printers_and_peer_targets_still_run_as_single_lanes(self) -> None:
        for lane in ("printers", "filament-machines", "projects-production"):
            with self.subTest(lane=lane), patch.object(rust, "test_owner") as test:
                self.assertEqual(shards.cells([lane]), {lane: lane})
                shards.test(lane, Path("inputs"))
                test.assert_called_once_with(lane, Path("inputs"))

    def test_merger_requires_every_shard_and_combines_their_counters_before_export(self) -> None:
        with TemporaryDirectory() as tmp, patch.object(rust, "merge_profiles") as merge:
            root = Path(tmp).resolve()
            cells = list(shards.cells(["prism3d", "shared"]))
            for cell in cells:
                if cell != "slicer-orca":
                    write_inputs(root, cell)
            with self.assertRaises(rust.ArtifactSetMismatchError) as missing:
                shards.report(["prism3d", "shared"], root)
            self.assertEqual(missing.exception.missing, {"slicer-orca"})
            write_inputs(root, "slicer-orca")
            profile = root / "prism3d-devices/1.profraw"
            profile.write_bytes(b"")
            with self.assertRaises(rust.MissingInputError):
                shards.report(["prism3d", "shared"], root)
            merge.assert_not_called()
            profile.write_text("recovered")
            shards.report(["prism3d", "shared"], root)
            merge.assert_called_once_with(
                root,
                [root / cell / "0.map" for cell in cells],
                [root / cell / "1.profraw" for cell in cells],
            )
            write_inputs(root, "prism3d")
            with self.assertRaises(rust.ArtifactSetMismatchError):
                shards.report(["prism3d", "shared"], root)

    def test_snapshot_is_instrumented_and_does_not_execute_tests(self) -> None:
        with (
            patch.object(rust, "output", return_value="RUSTFLAGS=-Cinstrument-coverage"),
            patch.object(shards, "run") as cargo,
        ):
            shards.snapshot()
        self.assertEqual(cargo.call_args.args[0], ["cargo", "test", "--locked", "--workspace", "--lib", "--no-run"])
        env = cargo.call_args.kwargs["env"]
        self.assertEqual(env["RUSTFLAGS"], "-Cinstrument-coverage")
        self.assertEqual(env["CARGO_TARGET_DIR"], str(Path("target/llvm-cov-target").resolve()))
