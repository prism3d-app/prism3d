"""Preview the Actions gate without fetching a base or contacting Codecov."""

import sys
from collections.abc import Sequence
from pathlib import Path

from tools.ci import actions, rust_shards
from tools.ci.browser_apps import published_uses
from tools.ci.changes import FULL, Selection, select
from tools.process import exit_status, output


def local_paths() -> list[str]:
    """Include branch commits, staged and unstaged edits, both rename paths, and new files."""
    tracked = output(["git", "diff", "--merge-base", "--no-renames", "--name-only", "-z", "origin/main", "--"])
    new = output(["git", "ls-files", "--others", "--exclude-standard", "-z"])
    return sorted(set((tracked + new).split("\0")) - {""})


def describe(plan: Selection) -> str:
    if plan == FULL:
        return "all checks"
    groups = (
        ("Rust", rust_shards.cells(sorted(plan.rust_lanes))),
        ("web", plan.web),
        ("browser", [cell["name"] for cell in actions.browser_cells(plan)]),
        ("sandbox", plan.sandboxes),
        ("checks", plan.checks),
    )
    return "; ".join(f"{label}: {', '.join(sorted(items))}" for label, items in groups if items) or "no extra checks"


def preview(paths: Sequence[str]) -> None:
    consumers = published_uses(Path.cwd())
    print("Local path selection only. Hosted CI applies the same rules to the tested merge.")
    if not paths:
        paths = local_paths()
        print("Comparing the working tree with the merge base of origin/main.")
    plan = select(paths, consumers)
    if len(paths) > 1:
        for path in paths:
            print(f"  {path!r} -> {describe(select([path], consumers))}")
    print(f"Combined selection: {describe(plan)}")
    jobs = [name for name, required in actions.required_jobs(plan).items() if required]
    print(f"Required jobs: {', '.join(jobs)}")


def main(argv: Sequence[str]) -> int:
    return exit_status(lambda: preview(argv))


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
