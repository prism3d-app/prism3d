"""Read artifacts from a specified GitHub Actions workflow run without extracting paths."""

import hashlib
import os
import re
import stat
from pathlib import Path
from typing import Any
from urllib.request import Request, urlopen
from zipfile import ZipFile

from tools.ci import REPOSITORY
from tools.ci.visual_review import github
from tools.process import ToolError

SHA = re.compile(r"[0-9a-f]{40}")
CI_WORKFLOW = ".github/workflows/ci.yml"
MAIN_WORKFLOW = ".github/workflows/main-coverage.yml"


def find(run_id: int, name: str) -> github.Document | None:
    if not re.fullmatch(r"[a-z0-9-]+", name):
        raise ValueError("Invalid artifact name")
    response = github.request(f"actions/runs/{run_id}/artifacts?name={name}&per_page=100")
    matches = [artifact for artifact in response["artifacts"] if artifact["name"] == name and not artifact["expired"]]
    if len(matches) > 1:
        raise ToolError("More than one matching Actions artifact")
    return matches[0] if matches else None


def download(artifact: github.Document, destination: Path, limit: int) -> None:
    size = int(artifact["size_in_bytes"])
    digest = artifact["digest"]
    if not 0 < size <= limit or not re.fullmatch(r"sha256:[0-9a-f]{64}", digest):
        raise ToolError("Invalid Actions artifact size or digest")
    url = f"https://api.github.com/repos/{REPOSITORY}/actions/artifacts/{int(artifact['id'])}/zip"
    request = Request(url)
    # Unredirected credentials stop at GitHub's API, not the signed Blob URL.
    request.add_unredirected_header("Authorization", f"Bearer {os.environ['GITHUB_TOKEN']}")
    measured = hashlib.sha256()
    received = 0
    with urlopen(request, timeout=45) as response, destination.open("xb") as file:
        while data := response.read(1024 * 1024):
            received += len(data)
            if received > size:
                raise ToolError("Actions artifact exceeded its declared size")
            measured.update(data)
            file.write(data)
    if received != size or f"sha256:{measured.hexdigest()}" != digest:
        raise ToolError("Actions artifact does not match its published digest")


def members(path: Path, expected: set[str], limit: int, *, file_limit: int | None = None) -> dict[str, bytes]:
    """Bound both expansion and entry count. Never extract paths or modes supplied by the archive."""
    with ZipFile(path) as bundle:
        files = bundle.infolist()
        if len(files) != len(expected) or {entry.filename for entry in files} != expected:
            raise ValueError("Unexpected or missing Actions artifact entries")
        if sum(entry.file_size for entry in files) > limit:
            raise ValueError("Actions artifact exceeds its expanded size limit")
        for entry in files:
            mode = stat.S_IFMT(entry.external_attr >> 16)
            if mode not in (0, stat.S_IFREG) or not 0 < entry.file_size <= (file_limit or limit):
                raise ValueError("Invalid Actions artifact entry")
        return {entry.filename: bundle.read(entry) for entry in files}


def workflow_run(run: github.Document, path: str, event: str) -> bool:
    return (run.get("path"), run.get("event"), run.get("repository", {}).get("full_name")) == (
        path,
        event,
        REPOSITORY,
    )


def runs(workflow: str, event: str, sha: str, *, branch: str = "") -> list[github.Document]:
    if not SHA.fullmatch(sha):
        raise ValueError("Expected a full commit SHA")
    suffix = f"&branch={branch}" if branch else ""
    result = github.request(
        f"actions/workflows/{Path(workflow).name}/runs?event={event}&head_sha={sha}&per_page=100{suffix}"
    )
    if result["total_count"] > len(result["workflow_runs"]):
        raise ToolError("Too many Actions runs to identify the matching evidence safely")
    return [run for run in result["workflow_runs"] if workflow_run(run, workflow, event) and run["head_sha"] == sha]


def pr_run(pr: github.PullHead, run: github.Document, pull: github.Document, workflow: str = CI_WORKFLOW) -> bool:
    source: dict[str, Any] = run.get("head_repository") or {}
    return (
        workflow_run(run, workflow, "pull_request")
        and github.matching_head(pr, pull)
        and (run["head_sha"], run["head_branch"], source.get("full_name"))
        == (pr.head, pull["head"]["ref"], pull["head"]["repo"]["full_name"])
    )


def latest(pr: github.PullHead, workflow: str = CI_WORKFLOW) -> github.Document | None:
    pull = github.request(f"pulls/{pr.number}")
    candidates = [run for run in runs(workflow, "pull_request", pr.head) if pr_run(pr, run, pull, workflow)]
    return max(candidates, key=lambda run: int(run["id"]), default=None)


def current_attempt(pr: github.MergeHead, run_id: int, attempt: int) -> github.Document | None:
    """Bind evidence to the latest attempt and GitHub's current test merge."""
    if github.current_merge(pr, settle=True) != pr:
        return None
    run = latest(pr)
    if not run or (run["id"], run["run_attempt"]) != (run_id, attempt):
        return None
    return run if find(run_id, f"tested-merge-{pr.merge}") else None


def current(pr: github.MergeHead, run_id: int, attempt: int, *, success: bool = False) -> bool:
    run = current_attempt(pr, run_id, attempt)
    return bool(run and run["status"] == "completed" and (not success or run["conclusion"] == "success"))


def ci_head(event: github.Document, *, early: bool = False) -> github.PullHead | None:
    """Only accept the exact open PR behind this repository's CI workflow."""
    run = event["workflow_run"]
    if not workflow_run(run, CI_WORKFLOW, "pull_request"):
        return None
    # The requested event normally carries a queued run, not a running job.
    if early:
        if event.get("action") != "requested" or run["run_attempt"] != 1:
            return None
    elif run["status"] != "completed":
        return None
    return pull_head(run)


def pull_head(run: github.Document) -> github.PullHead | None:
    if not (source := run.get("head_repository")):
        return None
    head = run["head_sha"]
    number = github.for_head(head, run["head_branch"], source["full_name"])
    return github.PullHead(number, head) if number else None


def requested(
    name: str, event: github.Document, *, early: bool = False
) -> tuple[github.PullHead, github.Document | None] | None:
    if name == "workflow_run":
        run = event["workflow_run"]
        # Discover failures too, so the visual reviewer can distinguish a failed render from a skip.
        head = ci_head(event, early=early)
        return (head, run) if head else None
    if name == "workflow_dispatch":
        return github.manual_head(event), None
    raise ToolError("Unexpected Actions publication event")
