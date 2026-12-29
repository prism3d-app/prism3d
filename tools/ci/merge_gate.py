"""Publish the aggregate merge check from trusted main using Actions metadata only."""

import json
import os
import sys
from collections.abc import Sequence
from enum import StrEnum
from pathlib import Path

from tools.ci import REPOSITORY, attribution
from tools.ci import actions_artifacts as artifacts
from tools.ci.visual_review import github
from tools.ci.visual_review.github import Document
from tools.process import ToolError, exit_status

CHECK = "CI passed"
WORKLOAD = "CI workload"
ATTRIBUTION = "Check PR and commit attribution"
ATTRIBUTION_WORKFLOW = ".github/workflows/attribution.yml"


class Blocker(StrEnum):
    EVIDENCE = "Rerun CI for the current merge; its completion evidence is missing."
    WORKLOAD = "The selected CI jobs and coverage gate did not pass."
    ATTRIBUTION = "The latest PR and commit attribution check has not passed."
    DESCRIPTION = "Remove agent credits from the PR description."
    PUBLICATION = "Visual review publication is missing for this CI attempt."


def requested(name: str, event: Document) -> github.PullHead | None:
    if name == "workflow_dispatch":
        return github.manual_head(event)
    if name != "workflow_run":
        raise ToolError("Unexpected merge gate event")
    run = event["workflow_run"]
    if artifacts.workflow_run(run, ATTRIBUTION_WORKFLOW, "pull_request"):
        return artifacts.pull_head(run)
    return artifacts.ci_head(event)


def jobs(run: Document) -> list[Document]:
    path = f"actions/runs/{run['id']}/attempts/{run['run_attempt']}/jobs?per_page=100"
    result = github.request(path)
    rows: list[Document] = result["jobs"]
    if len(rows) != result["total_count"]:
        raise ToolError("Incomplete job list for the merge gate")
    return rows


def passed(rows: Sequence[Document], name: str) -> bool:
    matches = [job for job in rows if job["name"] == name]
    return len(matches) == 1 and (matches[0]["status"], matches[0]["conclusion"]) == ("completed", "success")


def blocker(
    conclusion: str, rows: Sequence[Document], credited: bool, attributed: bool, published: bool
) -> Blocker | None:
    # A failed advisory Codecov upload can turn the workflow red independently of the workload.
    if not passed(rows, WORKLOAD) or not accepted_result(conclusion, rows):
        return Blocker.WORKLOAD
    if credited:
        return Blocker.DESCRIPTION
    if not attributed:
        return Blocker.ATTRIBUTION
    if not published:
        return Blocker.PUBLICATION
    return None


def accepted_result(conclusion: str, rows: Sequence[Document]) -> bool:
    if conclusion == "success":
        return True
    failed = [job["name"] for job in rows if job["conclusion"] not in ("success", "skipped")]
    return conclusion == "failure" and failed == ["Upload to Codecov"]


def attributed(head: github.PullHead) -> bool:
    run = artifacts.latest(head, ATTRIBUTION_WORKFLOW)
    return bool(
        run and run["status"] == "completed" and run["conclusion"] == "success" and passed(jobs(run), ATTRIBUTION)
    )


def summary(pr: github.Target) -> str:
    return f"[CI workload]({pr.attempt_url}), attribution and visual review publication passed."


def invalidate(merge: github.MergeHead) -> None:
    # An edit can arrive after the seven-day receipt expires, or during a rerun.
    # Neither may leave an earlier successful aggregate in force.
    check = github.find_check(merge, CHECK)
    if check and check["conclusion"] == "success" and github.current_merge(merge) == merge:
        github.publish_check(merge, CHECK, "failure", CHECK, Blocker.EVIDENCE)


def publish(pr: github.Target, conclusion: str, rows: Sequence[Document]) -> None:
    merge = github.MergeHead(pr.number, pr.head, pr.merge)
    published = github.published(pr)
    checked = attributed(pr)
    if not artifacts.current(merge, pr.run_id, pr.attempt):
        invalidate(merge)
        return
    # An edit does not change either SHA. Check the live description too, even on a
    # rerun of an earlier attribution event whose payload contains the old body.
    pull = github.request(f"pulls/{pr.number}")
    if not github.matching_head(pr, pull) or pull["merge_commit_sha"] != pr.merge:
        return
    problem = blocker(conclusion, rows, attribution.has_credit(pull["body"] or ""), checked, published)
    if problem:
        github.publish_check(merge, CHECK, "failure", problem, f"{problem} [CI attempt]({pr.attempt_url})")
    else:
        github.publish_check(merge, CHECK, "success", CHECK, summary(pr))


def refresh(head: github.PullHead) -> None:
    # Events can queue out of order. Reconcile the latest pair under the writer lock,
    # never the success or failure carried by the event that woke this job.
    merge = github.current_merge(head, settle=True)
    if not merge:
        return
    run = artifacts.latest(head)
    if not run or run["status"] != "completed":
        invalidate(merge)
        return
    rows = jobs(run)
    # Install the trusted publisher before renaming the required job in ci.yml.
    if any(job["name"] == CHECK for job in rows):
        return
    pr = github.Target(head.number, head.head, merge.merge, run["id"], run["run_attempt"])
    publish(pr, run["conclusion"], rows)


def reconcile() -> None:
    if (os.environ["GITHUB_REPOSITORY"], os.environ["GITHUB_REF"]) != (REPOSITORY, "refs/heads/main"):
        raise ToolError("Merge gate requires the trusted main workflow")
    event = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text())
    if head := requested(os.environ["GITHUB_EVENT_NAME"], event):
        refresh(head)


def main(argv: Sequence[str]) -> int:
    del argv
    return exit_status(reconcile)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
