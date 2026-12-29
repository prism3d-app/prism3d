"""Split slow Actions lanes by Cargo executable, keeping both database passes together."""

import shlex
from collections.abc import Iterable, Mapping, Sequence
from pathlib import Path

from tools.ci import rust_owners as rust
from tools.process import run

# Each group takes whole integration executables. The original scope keeps all other
# targets, including new ones. See the Main timings through Actions run 52445387392.
GROUPS = {
    "prism3d": {
        "prism3d-printers": {
            "bambu",
            "controls",
            "history",
            "moonraker",
            "printer_events",
            "prusa_accounts",
            "prusalink",
        },
        "prism3d-devices": {
            "automation_drying",
            "automation_jobs",
            "automation_readings",
            "automation_recovery",
            "camera",
            "camera_preferences",
            "capture_settings",
            "finish_photo",
            "home_assistant",
        },
    },
    "filament": {"filament-inventory": {"imports", "inventory", "locations"}},
    "slicer-service": {"slicer-orca": {"orca_sandbox"}},
}
REMAINDER = {"prism3d": "prism3d-workshop", "filament": "filament-core"}
SLICER = ("slicer-engine", "slicer-service")
# The Slicer library exercises memory accounting at the root of a private cgroup v2 namespace.
LIBRARY_CELL = {"slicer-service": "slicer-orca"}


def scopes(lane: str) -> dict[str, tuple[str, ...]]:
    """Slicer jobs keep the shared coverage owner, but compile only the packages they exercise."""
    if lane == "shared":
        common = tuple(name for name in rust.OWNER_PACKAGES[lane] if name not in SLICER)
        return {"shared": common, **{name: (name,) for name in SLICER}}
    return {lane: rust.LINT_PACKAGES[lane]}


def cells(lanes: Iterable[str]) -> dict[str, str]:
    """Map each required artifact directory to its original owner or peer lane."""
    result: dict[str, str] = {}
    for lane in lanes:
        if lane not in rust.RUST_LANES:
            raise rust.PlanError(f"Unknown Rust lane: {lane}")
        names = (
            [lane]
            if lane in rust.PEER_TESTS
            else [cell for scope in scopes(lane) for cell in (*GROUPS.get(scope, {}), REMAINDER.get(scope, scope))]
        )
        for name in names:
            if name in result:
                raise rust.PlanError(f"Duplicate Rust shard: {name}")
            result[name] = lane
    return result


def integration_groups(scope: str, targets: Sequence[rust.Target]) -> dict[str, set[str]]:
    """Assign new integration targets to the remainder and reject overlapping or stale groups."""
    groups = GROUPS[scope]
    found = {name for _, kind, name in targets if kind == ("test",)}
    assigned: set[str] = set()
    for group in groups.values():
        if overlap := assigned & group:
            raise rust.PlanError(f"Duplicate {scope} integration targets: {sorted(overlap)}")
        assigned.update(group)
    if missing := assigned - found:
        raise rust.PlanError(f"Update the {scope} shard for missing integration targets: {sorted(missing)}")
    return {**groups, REMAINDER.get(scope, scope): found - assigned}


def partition(scope: str, cell: str, targets: Sequence[rust.Target]) -> tuple[list[str], list[rust.Target]]:
    """Produce the Cargo target flags and the independent inventory to check after compilation."""
    if scope not in GROUPS:
        return ["--tests"], list(targets)
    remainder = REMAINDER.get(scope, scope)
    names = integration_groups(scope, targets)[cell]
    kinds: dict[tuple[str, ...], str] = {("lib",): LIBRARY_CELL.get(scope, remainder), ("bin",): remainder}
    selected = [t for t in targets if (t[2] in names if t[1] == ("test",) else kinds[t[1]] == cell)]
    if not selected:
        raise rust.PlanError(f"Empty Rust shard for {cell}")
    flags = [flag for kind, flag in [(("lib",), "--lib"), (("bin",), "--bins")] if kinds[kind] == cell]
    for name in sorted(names):
        flags.extend(["--test", name])
    return flags, selected


def build_plan(
    lane: str, cell: str, packages: Mapping[str, str], inventory: Sequence[rust.Target]
) -> tuple[list[str], list[rust.Target]]:
    for scope, names in scopes(lane).items():
        if cell in GROUPS.get(scope, {}) or cell == REMAINDER.get(scope, scope):
            targets = [target for target in inventory if packages[target[0]] in names]
            flags, expected = partition(scope, cell, targets)
            package_flags = [arg for name in names for arg in ("-p", name)]
            return ["cargo", "test", "--locked", *package_flags, *flags], expected
    raise rust.PlanError(f"Unknown {lane} shard: {cell}")


def test(cell: str, root: Path) -> None:
    lane = cells(rust.RUST_LANES)[cell]
    if lane != "shared" and lane not in GROUPS:
        rust.test_owner(lane, root)
        return
    packages = rust.workspace_packages()
    ids = {package["id"]: package["name"] for package in packages}
    command, targets = build_plan(lane, cell, ids, rust.plan(packages)[lane])
    print(shlex.join(command), flush=True)
    directory = root.resolve() / cell
    with rust.instrumented_tests(command, targets, directory) as (env, binaries):
        if cell == "slicer-orca":
            (library,) = [Path(path) for path, target in binaries.items() if target and target[1] == ("lib",)]
            rust.run_orca_proof(binaries, packages, env, directory, library=library)
        else:
            rust.run_tests(lane, command, env)


def report(lanes: Sequence[str], root: Path) -> None:
    # Derive the required set from logical owners, not from the emitted matrix or the downloaded files.
    expected = list(cells(lanes))
    if not expected:
        raise rust.PlanError("Cannot combine an empty Rust plan")
    maps, profiles = rust.llvm_inputs(root.resolve(), expected)
    rust.merge_profiles(root, maps, profiles)


def snapshot() -> None:
    """Warm dependencies, not verdicts. rust-cache prunes workspace crates before saving."""
    run(["cargo", "test", "--locked", "--workspace", "--lib", "--no-run"], env=rust.coverage_environment())
