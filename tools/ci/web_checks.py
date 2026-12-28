"""Build web publications and run the selected Actions browser and release checks."""

import os
from pathlib import Path

from tools.ci.changes import APPS, Selection
from tools.process import ROOT, ToolError, run

CAD_BROWSERS = ("chromium", "firefox", "webkit")


def engines(app: str) -> tuple[str, ...]:
    if app not in APPS:
        raise ToolError(f"Unknown browser app: {app}")
    return CAD_BROWSERS if app == "cad" else ("chromium",)


def playwright(config: str, *options: str) -> None:
    run(["bunx", "playwright", "test", "-c", config, "--workers=2", *options], cwd=ROOT / "e2e")


def browser(app: str, engine: str) -> None:
    if engine not in engines(app):
        raise ToolError(f"Unsupported browser for {app}: {engine}")
    run(["bun", "run", "--cwd", f"apps/{app}/web", "build"])
    if app == "production":
        run(["bun", "run", "--filter", "@prism3d/host", "build"], env={**os.environ, "PRISM3D_BARE_APP": app})
    options = [f"--project={engine}"] if app == "cad" else []
    playwright("apps.config.ts", *options)
    if app == "filament":
        run(["bun", "run", "--filter", "@prism3d/host", "build"])
        playwright("bare-host.filament.config.ts")
    if app == "settings":
        playwright("contracts.config.ts", "--project=*-settings-stand-in")
    elif app in ("filament", "printers", "projects"):
        playwright("contracts.config.ts", f"--project={app}-*")


def release(plan: Selection, directory: Path, *, main: bool) -> None:
    """Main only needs the release LCOV. Build and verify the publications on PRs."""
    run(["python3", "-B", "-m", "tools.ci.web_owners", "release", directory / "release"])
    if main:
        return
    run(["bun", "run", "build"])
    run(["bun", "run", "--filter", "@prism3d/host", "build:printers-only"])
    run(["bun", "run", "--filter", "@prism3d/host", "build"])
    run(["bun", "run", "test:release-artifacts"])
    if plan.composed or "filament" in plan.web:
        run(["python3", "-B", "-m", "tools.ci.lit_build"])
