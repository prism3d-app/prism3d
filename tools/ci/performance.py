"""Read GitHub Actions and Checks metadata via gh and print a Markdown PR performance report."""

import argparse
import json
import math
import re
import sys
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import datetime
from enum import StrEnum

from tools.ci import REPOSITORY, actions_artifacts, fork_semgrep, rust_owners, rust_shards
from tools.ci.visual_review import github
from tools.ci.visual_review.github import Document
from tools.process import ToolError, output

ATTRIBUTION = "Check PR and commit attribution"
GATE = "CI passed"
TARGET_SECONDS = 600


class Scope(StrEnum):
    WEB = "Narrow web"
    SERVICE = "Service"
    BROAD = "Broad/shared"
    OTHER = "Other"


@dataclass(frozen=True)
class Sample:
    run_id: int
    created: datetime
    first: str
    retries: int
    scope: Scope
    gate: int | None
    required: int | None
    runner_seconds: int | None
    retry_seconds: int | None


def get(path: str) -> Document:
    command = ["gh", "api", "--method", "GET", f"repos/{REPOSITORY}/{path}"]
    try:
        response = output(command)
    except ToolError as error:
        # Large job listings occasionally return a transient gateway error. Never retry rate limits.
        if not re.search(r"\(HTTP 50[234]\)", str(error)):
            raise
        response = output(command)
    data: Document = json.loads(response)
    return data


def listing(path: str, key: str, pages: int = 1) -> list[Document]:
    """Never infer a unique check or sum a workload from a truncated listing."""
    rows: dict[int, Document] = {}
    separator = "&" if "?" in path else "?"
    try:
        for page in range(1, pages + 1):
            result = get(f"{path}{separator}per_page=100&page={page}")
            rows.update((row["id"], row) for row in result[key])
            if len(rows) == result["total_count"]:
                return list(rows.values())
    except ToolError as error:
        print(f"Cannot read {path}: {error}", file=sys.stderr)
        return []
    print(f"Incomplete GitHub data: {path}", file=sys.stderr)
    return []


def measured_lanes(jobs: Sequence[Document]) -> tuple[set[str], set[str]]:
    lanes = rust_shards.cells(rust_owners.RUST_LANES)
    web, rust = set(), set()
    for job in jobs:
        match = re.fullmatch(r"measured / (Web|Rust) \((.+)\)", job["name"])
        if match and match[1] == "Web":
            web.add(match[2])
        elif match:
            rust.add(lanes.get(match[2], match[2]))
    return web, rust


def scope(jobs: Sequence[Document]) -> Scope:
    """Classify by measured owners, not branches, PR titles or the number of parallel shards."""
    web, rust = measured_lanes(jobs)
    owners = rust - {rust_owners.COMPOSITION} - rust_owners.PEER_TESTS.keys()
    if "shared" in web | rust or len(web) + len(owners) > 1 or (web and rust):
        return Scope.BROAD
    if web:
        return Scope.WEB
    return Scope.SERVICE if rust else Scope.OTHER


def seconds(start: datetime, end: str | None) -> int | None:
    if not end:
        return None
    elapsed = int((datetime.fromisoformat(end) - start).total_seconds())
    return elapsed if elapsed >= 0 else None


def runner_time(jobs: Sequence[Document]) -> int | None:
    if not jobs:
        return None
    total = 0
    for job in jobs:
        if job["conclusion"] == "cancelled" and not job.get("runner_id"):
            continue  # Cancelled before assignment.
        if not job.get("started_at"):
            return None
        duration = seconds(datetime.fromisoformat(job["started_at"]), job.get("completed_at"))
        if duration is None:
            return None
        total += duration
    return total


def retry_time(initial: Sequence[Document], repeated: Sequence[Document]) -> int | None:
    """Failed-only retries copy earlier executions under new job IDs, even across multiple attempts."""
    if not repeated:
        return None
    first_attempt: dict[tuple[int, str, str | None, str | None], int] = {}
    executed = []
    for job in sorted([*initial, *repeated], key=lambda row: row["run_attempt"]):
        attempt = job["run_attempt"]
        if job.get("runner_id"):
            key = (job["runner_id"], job["name"], job.get("started_at"), job.get("completed_at"))
            if first_attempt.setdefault(key, attempt) < attempt:
                continue
        if attempt > 1:
            executed.append(job)
    return runner_time(executed) if executed else 0


def completion(rows: Sequence[Document], name: str, created: datetime) -> int | None:
    matches = [row for row in rows if row["name"] == name]
    if len(matches) != 1 or matches[0]["conclusion"] != "success":
        return None
    return seconds(created, matches[0].get("completed_at"))


def checks(sha: str) -> list[Document]:
    rows = listing(f"commits/{sha}/check-runs?filter=all", "check_runs")
    return [row for row in rows if row["app"]["slug"] == "github-actions"]


def visual_time(run_id: int, head: str, merge: str, created: datetime, published: Sequence[Document]) -> int | None:
    receipts = [row for row in published if row["name"] == github.PUBLISHED]
    visual = completion(receipts, github.PUBLISHED, created)
    if visual is None:
        return None
    # The publisher updates a single check per PR. A later attempt can replace the receipt.
    identity = re.fullmatch(r"visual-review-published-([1-9]\d*)", receipts[0].get("external_id") or "")
    if not identity:
        return None
    target = github.Target(int(identity[1]), head, merge, run_id, 1)
    if receipts[0].get("output", {}).get("summary") != target.receipt_summary:
        return None
    return visual


def last_required(run_id: int, head: str, created: datetime, gate: int) -> int | None:
    artifacts = listing(f"actions/runs/{run_id}/artifacts", "artifacts")
    merges = [a["name"].removeprefix("tested-merge-") for a in artifacts if a["name"].startswith("tested-merge-")]
    if len(merges) != 1 or not actions_artifacts.SHA.fullmatch(merges[0]):
        return None
    merge = merges[0]
    published = checks(merge)
    visual = visual_time(run_id, head, merge, created, published)
    if visual is None:
        return None
    # Actions records sibling pull_request checks on the head. Trusted fork scans publish on the merge.
    siblings = checks(head)
    attribution = completion(siblings, ATTRIBUTION, created)
    semgrep = completion(siblings + published, fork_semgrep.CHECK, created)
    if attribution is None or semgrep is None:
        return None
    return max(gate, visual, attribution, semgrep)


def measure(run: Document) -> Sample:
    run_id = int(run["id"])
    created = datetime.fromisoformat(run["created_at"])
    retries = int(run["run_attempt"]) - 1
    first = run["conclusion"]
    if retries:
        try:
            first = get(f"actions/runs/{run_id}/attempts/1")["conclusion"]
        except ToolError:
            first = "unknown"
    jobs = listing(f"actions/runs/{run_id}/jobs?filter=all", "jobs", pages=3)
    active = [job for job in jobs if job["conclusion"] != "skipped"]
    initial = [job for job in active if job["run_attempt"] == 1]
    repeated = [job for job in active if 1 < job["run_attempt"] <= retries + 1]
    gate = completion(initial, GATE, created) if first == "success" else None
    required = last_required(run_id, run["head_sha"], created, gate) if gate is not None else None
    return Sample(
        run_id,
        created,
        first,
        retries,
        scope(initial),
        gate,
        required,
        runner_time(initial),
        retry_time(initial, repeated),
    )


def collect(window: int) -> list[Sample]:
    data = get("actions/workflows/ci.yml/runs?event=pull_request&status=completed&per_page=100")
    runs = {run["id"]: run for run in data["workflow_runs"]}
    ordered = sorted(runs.values(), key=lambda run: (run["created_at"], run["id"]), reverse=True)
    return [measure(run) for run in ordered[: 2 * window]]


def percentiles(values: Sequence[int]) -> tuple[int, int] | None:
    if not values:
        return None
    ordered = sorted(values)
    return ordered[math.ceil(len(values) * 0.5) - 1], ordered[math.ceil(len(values) * 0.9) - 1]


def clock(value: int) -> str:
    return f"{value // 60}:{value % 60:02}"


def timings(values: Sequence[int]) -> str:
    pair = percentiles(values)
    if pair is None:
        return "—"
    return f"{clock(pair[0])} / {clock(pair[1])} (n={len(values)})"


def minutes(values: Sequence[int | None]) -> str:
    measured = [value for value in values if value is not None]
    return f"{sum(measured) / 60:.1f} ({len(measured)}/{len(values)})" if measured else "—"


def latency_row(label: str, runs: Sequence[Sample]) -> None:
    period = f"{runs[-1].created:%Y-%m-%d %H:%M} to {runs[0].created:%m-%d %H:%M}" if runs else "—"
    gate = [r.gate for r in runs if r.gate is not None]
    last = [r.required for r in runs if r.required is not None]
    successes = sum(r.first == "success" for r in runs)
    target = f"{sum(value <= TARGET_SECONDS for value in last)}/{len(last)}" if last else "—"
    missing = f"{successes - len(last)}/{successes}" if successes else "—"
    print(f"| {label}: {period} | {timings(gate)} | {timings(last)} | {target} | {missing} |")


def by_scope(windows: dict[str, Sequence[Sample]]) -> None:
    print("| Measured lanes | Recent last required | Previous last required |")
    print("|---|---|---|")
    for group in Scope:
        cells = [
            timings([r.required for r in runs if r.scope == group and r.required is not None])
            for runs in windows.values()
        ]
        print(f"| {group} | {' | '.join(cells)} |")
    slowest = max(((r.required, r.run_id) for r in windows["Recent"] if r.required is not None), default=None)
    if slowest:
        elapsed, run_id = slowest
        print(
            f"\nSlowest recent measurement: [{clock(elapsed)}](https://github.com/{REPOSITORY}/actions/runs/{run_id})."
        )


def report(samples: Sequence[Sample], window: int) -> None:
    windows = {"Recent": samples[:window], "Previous": samples[window:]}
    print("## CI performance · completed PR runs\n")
    print("Successful first attempts from creation, P50 / P90 (m:ss, nearest rank). — = unavailable.\n")
    print("| Created (UTC) | CI passed | Last required | ≤10 min | Missing last / successes |")
    print("|---|---|---|---|---|")
    for label, runs in windows.items():
        latency_row(label, runs)
    print("\nLast required includes attribution, Semgrep and the tested merge's Visual review published receipt.\n")
    by_scope(windows)
    print("\nCI runner-minutes: summed job durations, not billing (measured runs / eligible runs).\n")
    print("| Window | Runs | Failed first | Cancelled first | Other/unknown first | First min | Retries | Retry min |")
    print("|---|---|---|---|---|---|---|---|")
    for label, runs in windows.items():
        outcomes = [r.first for r in runs]
        failed = outcomes.count("failure") + outcomes.count("timed_out")
        cancelled = outcomes.count("cancelled")
        other = len(runs) - failed - cancelled - outcomes.count("success")
        initial = minutes([r.runner_seconds for r in runs])
        repeated = minutes([r.retry_seconds for r in runs if r.retries])
        print(
            f"| {label} | {len(runs)} | {failed} | {cancelled} | {other} | {initial} | "
            f"{sum(r.retries for r in runs)} | {repeated} |"
        )
    print("\nCold builds, snapshot hits and exact Main baseline waits are unavailable from job metadata.")


def main(argv: Sequence[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--window", type=int, default=20, choices=range(1, 31), metavar="1..30")
    args = parser.parse_args(argv)
    try:
        report(collect(args.window), args.window)
    except (ToolError, OSError, ValueError, KeyError, TypeError) as error:
        detail = str(error).partition("\n")[0]
        print(f"CI performance: cannot read GitHub run data: {detail}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
