"""Build each selected Compose image once and share it only within this Actions run."""

import hashlib
import json
import os
import re
import sys
from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import Any

from tools.e2e import hosted, sandbox
from tools.process import ROOT, ToolError, exit_status, run

GROUP = {
    "prism3d": "workshop",
    "workshop-schema": "workshop",
    "mocks": "workshop",
    "projects": "projects",
    "identity-host": "identity",
    "workspace-provider": "identity",
    "filament": "filament",
}
BINARIES = {
    "workshop": "prism3d",
    "projects": "project-service",
    "identity": "projects-host",
    "filament": "filament-service",
}
# Each family is a separate Actions job so a slow Workshop build cannot block Filament.
FAMILIES = ("printers", "filament", "projects", "composed")


def groups(cells: Sequence[str]) -> list[str]:
    suites = (sandbox.SUITES[hosted.sandbox_args(cell)[0]] for cell in cells)
    return sorted({GROUP[service] for suite in suites for service in suite.prebuilt_services})


def families(cells: Sequence[str]) -> dict[str, list[str]]:
    result: dict[str, list[str]] = {name: [] for name in FAMILIES}
    for cell in cells:
        family = "composed" if cell == "screenshots" else cell.rpartition("-")[0]
        result[family].append(cell)
    return result


def jobs(cells: Sequence[str]) -> dict[str, bool]:
    selected = groups(cells)
    return {
        "build-web": bool(cells),
        **{f"{stage}-{group}": group in selected for group in BINARIES for stage in ("build", "image")},
        **{f"e2e-{name}": bool(suites) for name, suites in families(cells).items()},
    }


def targets(name: str) -> dict[str, dict[str, Any]]:
    # Successful image producers remain usable on a failed-jobs retry of the same run.
    project = f"prism3d-e2e-images-{os.environ['GITHUB_RUN_ID']}-{os.environ['GITHUB_SHA']}"
    builds: dict[str, dict[str, Any]] = json.loads(hosted.bake(name, project))["target"]
    if set(builds) != set(sandbox.SUITES[name].prebuilt_services):
        raise ToolError(f"Unexpected Compose build services for {name}")
    for service, target in builds.items():
        portable = dict(target)
        for key in ("context", "dockerfile"):
            path = Path(portable[key])
            if path.is_absolute():
                portable[key] = str(path.relative_to(ROOT))
        identity = hashlib.sha256(json.dumps(portable, sort_keys=True).encode()).hexdigest()
        target["tags"] = [f"{project}-{service}:{identity}"]
    return builds


def payloads(group: str, root: Path) -> dict[str, str]:
    """BuildKit substitutes these two scratch stages; missing inputs must never trigger a rebuild."""
    web = root / "web"
    binary = root / "binary"
    required = [
        binary / "usr/local/bin" / BINARIES[group],
        *(web / path / "index.html" for path in ("filament", "projects", "projects-standalone", "workshop")),
        web / "projects/with-workflow.html",
        web / "projects-standalone/login.html",
    ]
    for path in required:
        if not path.is_file() or path.is_symlink() or not path.stat().st_size:
            raise ToolError(f"Missing or invalid sandbox build input: {path}")
    return {"web-payload": str(web), f"{group}-payload": str(binary)}


def assembly(service: str, target: dict[str, Any], contexts: Mapping[str, str]) -> dict[str, Any]:
    if service in {"mocks", "workspace-provider"}:
        return target
    # Release/version args change the compiled outputs. Never silently
    # substitute the default CI payloads for a customized build.
    if target.get("contexts") or set(target.get("args", {})) - {"FILAMENT_CATALOG_REFERENCE"}:
        raise ToolError(f"Unsupported sandbox build overrides for {service}")
    return {**target, "contexts": dict(contexts)}


def build_plan(group: str, cells: Sequence[str], contexts: Mapping[str, str]) -> dict[str, Any]:
    """Deduplicate identical targets, not differing Compose overrides."""
    selected = {}
    for name in sorted({hosted.sandbox_args(cell)[0] for cell in cells}):
        if group not in {GROUP[service] for service in sandbox.SUITES[name].prebuilt_services}:
            continue
        for service, target in targets(name).items():
            if GROUP[service] == group:
                build = assembly(service, target, contexts)
                selected[build["tags"][0]] = build
    if not selected:
        raise ToolError(f"No selected builds for {group}")
    builds = {f"image-{i}": target for i, target in enumerate(selected.values())}
    return {"group": {"default": {"targets": list(builds)}}, "target": builds}


def artifact_ids(cell: str, outputs: Mapping[str, str]) -> str:
    required = groups([cell])
    if set(outputs) != set(required):
        raise ToolError(f"Expected just {required} image producers for {cell}")
    ids = [outputs[group] for group in required]
    require_ids(ids)
    return ",".join(ids)


def require_ids(ids: Sequence[str]) -> None:
    if not ids or len(set(ids)) != len(ids) or not all(re.fullmatch("[1-9][0-9]*", value) for value in ids):
        raise ToolError("Expected distinct, positive artifact IDs from the selected producers")


def restore(cell: str, directory: Path) -> None:
    expected = {f"{group}.tar" for group in groups([cell])}
    if not directory.is_dir() or directory.is_symlink() or {path.name for path in directory.iterdir()} != expected:
        raise ToolError(f"Expected just {sorted(expected)} for {cell}")
    builds = targets(hosted.sandbox_args(cell)[0])
    for name in sorted(expected):
        archive = directory / name
        if archive.is_symlink() or not archive.is_file():
            raise ToolError(f"Expected a regular image archive: {archive}")
        run(["docker", "image", "load", "--input", archive])
        archive.unlink()
    destination = os.environ[sandbox.COMPOSED_IMAGE_PROJECT]
    for service, target in builds.items():
        run(["docker", "tag", "--", target["tags"][0], f"{destination}-{service}"])


def select_images(cell: str) -> None:
    needs = json.loads(os.environ["IMAGE_ARTIFACTS"])
    producers = {
        name.removeprefix("image-"): job["outputs"].get("artifact", "")
        for name, job in needs.items()
        if name.startswith("image-") and job["result"] == "success"
    }
    ids = artifact_ids(cell, producers)
    with Path(os.environ["GITHUB_OUTPUT"]).open("a") as outputs:
        print(f"ids={ids}", file=outputs)


def execute(action: str, key: str) -> None:
    temp = Path(os.environ["RUNNER_TEMP"])
    plan = temp / "sandbox.json"
    if action == "inputs":
        require_ids([os.environ["BINARY_ID"], os.environ["WEB_ID"]])
    elif action == "plan":
        contexts = payloads(key, temp)
        plan.write_text(json.dumps(build_plan(key, json.loads(os.environ["E2E_SUITES"]), contexts)))
    elif action == "save":
        tags = [target["tags"][0] for target in json.loads(plan.read_text())["target"].values()]
        run(["docker", "image", "save", "--output", temp / f"{key}.tar", *tags])
    elif action == "select":
        select_images(key)
    elif action == "restore":
        restore(key, temp / "images")
    else:
        raise ToolError(f"Unknown sandbox image action: {action}")


if __name__ == "__main__":
    sys.exit(exit_status(lambda: execute(*sys.argv[1:])) if len(sys.argv) == 3 else 2)
