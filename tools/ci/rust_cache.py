"""List GitHub Actions Rust coverage snapshots and delete stale ones only from trusted Main."""

import json
import os
import re
import sys
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import TypedDict

from tools.ci import REPOSITORY
from tools.process import ToolError, exit_status, output, run

MAIN = "refs/heads/main"
ENDPOINT = f"repos/{REPOSITORY}/actions/caches"
PREFIX = "v0-rust-rust-coverage-Linux-x64-"
KEY = re.compile(re.escape(PREFIX) + r"[0-9a-f]{8}-[0-9a-f]{8}")
IDLE = timedelta(hours=6)


@dataclass(frozen=True)
class Snapshot:
    id: int
    key: str
    created: datetime
    accessed: datetime
    size: int


class Cache(TypedDict):
    id: int
    key: str
    ref: str
    created_at: str
    last_accessed_at: str
    size_in_bytes: int


class Page(TypedDict):
    total_count: int
    actions_caches: list[Cache]


def inventory(pages: list[Page]) -> list[Cache]:
    rows = [row for page in pages for row in page["actions_caches"]]
    if not pages or any(page["total_count"] != len(rows) for page in pages):
        raise ToolError("Incomplete or changing cache inventory; retry with a fresh listing")
    if len({row["id"] for row in rows}) != len(rows):
        raise ToolError("Duplicate IDs in cache inventory; retry with a fresh listing")
    return rows


def snapshots() -> list[Snapshot]:
    # The API's key filter is a prefix match. Never let a similarly named cache
    # count towards retention or become a deletion target.
    query = f"{ENDPOINT}?ref={MAIN}&key={PREFIX}&per_page=100"
    try:
        pages = json.loads(output(["gh", "api", query, "--paginate", "--slurp"]))
        return [
            Snapshot(
                int(row["id"]),
                row["key"],
                datetime.fromisoformat(row["created_at"]),
                datetime.fromisoformat(row["last_accessed_at"]),
                int(row["size_in_bytes"]),
            )
            for row in inventory(pages)
            if row["ref"] == MAIN and KEY.fullmatch(row["key"])
        ]
    except (LookupError, TypeError, ValueError) as error:
        raise ToolError("Invalid Actions cache inventory") from error


def retired(entries: Sequence[Snapshot], now: datetime) -> list[Snapshot]:
    """Keep the latest snapshot, one fallback, and anything still in recent use."""
    newest = sorted(entries, key=lambda item: (item.created, item.id), reverse=True)
    return [item for item in newest[2:] if max(item.created, item.accessed) <= now - IDLE]


def opted_in() -> bool:
    return (
        os.environ.get("GITHUB_REPOSITORY") == REPOSITORY
        and os.environ.get("GITHUB_REF") == MAIN
        and os.environ.get("GITHUB_EVENT_NAME") in {"schedule", "workflow_dispatch"}
        and os.environ.get("PRUNE_RUST_CACHES") == "true"
    )


def maintain(*, apply: bool) -> None:
    if apply and not opted_in():
        raise ToolError("Rust snapshot deletion requires the opted-in maintenance workflow on main")
    candidates = retired(snapshots(), datetime.now(UTC))
    total = sum(item.size for item in candidates)
    print(f"{'Deleting' if apply else 'Preview:'} {len(candidates)} stale snapshots ({total / 2**20:.1f} MiB)")
    for item in candidates:
        print(f"{item.id} {item.key}: {item.size / 2**20:.1f} MiB, last used {item.accessed.isoformat()}", flush=True)
        if apply:
            run(["gh", "api", "--method", "DELETE", f"{ENDPOINT}/{item.id}"])


def main(argv: Sequence[str]) -> int:
    if list(argv) not in ([], ["--apply"]):
        return 2
    return exit_status(lambda: maintain(apply=bool(argv)))


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
