"""Publish review from trusted Main, consuming the PR's Actions render as data only."""

import json
import os
import sys
from pathlib import Path
from tempfile import TemporaryDirectory
from zipfile import BadZipFile

from tools.ci import actions_artifacts as artifacts
from tools.ci.actions import emit
from tools.ci.changes import visual_change
from tools.ci.coverage.from_rwx import REPOSITORY
from tools.ci.visual_review import comment, evidence, github, report
from tools.ci.visual_review.rules import Note, Review
from tools.process import ToolError, exit_status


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
        patches = evidence.merge_files(pr, pr.merge, base)
        problem = Note.REPORT
        artifact = artifacts.find(int(pr.run_id), f"visual-report-{pr.merge}")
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


def discover() -> None:
    event = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text())
    if request := artifacts.requested(os.environ["GITHUB_EVENT_NAME"], event):
        head, requested = request
        merge = github.current_merge(head, settle=True)
        run = requested or artifacts.latest(head)
        if merge and run and artifacts.current(merge, run["id"], run["run_attempt"]):
            emit(
                {
                    "number": str(head.number),
                    "head": head.head,
                    "merge": merge.merge,
                    "run": str(run["id"]),
                    "attempt": str(run["run_attempt"]),
                }
            )


def publish() -> None:
    merge = github.MergeHead(int(os.environ["PR_NUMBER"]), os.environ["PR_HEAD"], os.environ["PR_MERGE"])
    run, attempt = int(os.environ["PR_RUN"]), int(os.environ["PR_ATTEMPT"])
    if not artifacts.current(merge, run, attempt):
        return
    pr = github.Target(merge.number, merge.head, merge.merge, str(run))
    entries = github.comments(pr.number)
    result = review(pr, comment.intended(entries))
    if artifacts.current(merge, run, attempt):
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
