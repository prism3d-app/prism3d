"""Publish review from trusted Main, consuming the PR's Actions render as data only."""

import json
import os
import sys
from pathlib import Path
from tempfile import TemporaryDirectory
from time import sleep
from zipfile import BadZipFile

from tools.ci import REPOSITORY
from tools.ci import actions_artifacts as artifacts
from tools.ci.actions import emit
from tools.ci.changes import visual_change
from tools.ci.visual_review import comment, evidence, github, report
from tools.ci.visual_review.rules import Note, Review
from tools.process import ToolError, exit_status

POLL_SECONDS = 15
EARLY_WINDOW_SECONDS = 180


def review(pr: github.Target, intended: dict[str, str]) -> Review:
    problem = Note.MERGE
    try:
        git = github.request(f"git/commits/{pr.merge}")
        base, head = [entry["sha"] for entry in git["parents"]]
        if git["sha"] != pr.merge or head != pr.head or not artifacts.SHA.fullmatch(base):
            raise ValueError
        ancestry = github.request(f"compare/{base}...main?per_page=1&page=2")
        if ancestry["status"] not in ("ahead", "identical"):
            raise ValueError
        patches = evidence.merge_files(pr, base)
        problem = Note.REPORT
        artifact = artifacts.find(pr.run_id, f"visual-report-{pr.merge}")
        if not artifact:
            return Review(note=Note.REPORT if any(map(visual_change, patches)) else Note.SKIPPED)
        with TemporaryDirectory() as scratch:
            archive = Path(scratch) / "report.zip"
            artifacts.download(artifact, archive, report.MAX_ARCHIVE)
            files = artifacts.members(archive, report.expected_files(), report.MAX_ARCHIVE)
            verified = report.from_files(files, base)
        problem = Note.EXPORT
        return evidence.classify_report(pr, verified, base, patches, intended)
    except (*evidence.INVALID, BadZipFile):
        return Review(note=problem)


def render_conclusion(run_id: int) -> str | None:
    """None means not scheduled yet or still rendering. Ambiguous results must wait for CI."""
    jobs = github.request(f"actions/runs/{run_id}/attempts/1/jobs?per_page=100")
    renders = [job for job in jobs["jobs"] if job["name"] == "visual-report"]
    if jobs["total_count"] > len(jobs["jobs"]) or len(renders) > 1:
        return "unknown"
    if renders and renders[0]["status"] == "completed":
        return str(renders[0]["conclusion"])
    return None


def render_ready(run: github.Document) -> bool:
    """Watch only the first attempt. Retries can retain artifacts from earlier attempts."""
    if run["run_attempt"] != 1:
        return False
    for poll in range(1 + EARLY_WINDOW_SECONDS // POLL_SECONDS):
        if poll:
            sleep(POLL_SECONDS)
        if conclusion := render_conclusion(run["id"]):
            return conclusion in ("success", "skipped")
    return False


def ready(pr: github.Target, *, early: bool) -> bool:
    merge = github.MergeHead(pr.number, pr.head, pr.merge)
    run = artifacts.current_attempt(merge, pr.run_id, pr.attempt)
    allowed = {"in_progress", "completed"} if early else {"completed"}
    if not run or run["status"] not in allowed:
        return False
    return os.environ["GITHUB_EVENT_NAME"] == "workflow_dispatch" or not github.published(pr)


def target(name: str, event: github.Document, *, early: bool) -> github.Target | None:
    request = artifacts.requested(name, event, status="in_progress" if early else "completed")
    if not request:
        return None
    head, requested = request
    run = requested or artifacts.latest(head)
    if not run:
        return None
    if early and not render_ready(run):
        return None
    if merge := github.current_merge(head, settle=True):
        return github.Target(merge.number, merge.head, merge.merge, run["id"], run["run_attempt"])
    return None


def discover() -> None:
    event = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text())
    name = os.environ["GITHUB_EVENT_NAME"]
    early = name == "workflow_run" and event.get("action") == "in_progress"
    pr = target(name, event, early=early)
    if pr and ready(pr, early=early):
        emit(
            {
                "number": str(pr.number),
                "head": pr.head,
                "merge": pr.merge,
                "run": str(pr.run_id),
                "attempt": str(pr.attempt),
                "early": json.dumps(early),
            }
        )


def publish() -> None:
    pr = github.Target(
        int(os.environ["PR_NUMBER"]),
        os.environ["PR_HEAD"],
        os.environ["PR_MERGE"],
        int(os.environ["PR_RUN"]),
        int(os.environ["PR_ATTEMPT"]),
    )
    early = os.environ.get("PR_EARLY") == "true"
    # The completion fallback might have queued while the early writer held the PR lock.
    if not ready(pr, early=early):
        return
    entries = github.comments(pr.number)
    result = review(pr, comment.intended(entries))
    if early and result.note in (Note.REPORT, Note.MERGE):
        return
    if ready(pr, early=early):
        github.publish(pr, result, comment.body(pr, result), github.existing(entries))


def main() -> None:
    if (os.environ["GITHUB_REPOSITORY"], os.environ["GITHUB_REF"]) != (REPOSITORY, "refs/heads/main"):
        raise ToolError("Visual review requires the trusted main workflow")
    match sys.argv[1:]:
        case ["discover"]:
            discover()
        case ["publish"]:
            publish()
        case _:
            raise ToolError("Expected discover or publish")


if __name__ == "__main__":
    sys.exit(exit_status(main))
