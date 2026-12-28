"""Apply the LCOV policy using exact-commit Actions artifacts; publish advisory PR evidence."""

import json
import os
import sys
from pathlib import Path
from tempfile import TemporaryDirectory
from time import sleep
from zipfile import BadZipFile, ZipFile

from tools.ci import actions_artifacts as artifacts
from tools.ci.actions import emit
from tools.ci.coverage import codecov, pr_publish
from tools.ci.coverage.from_rwx import REPOSITORY
from tools.ci.coverage.owners import Owner, owners_at, read_owners
from tools.ci.coverage.reports import validated
from tools.ci.coverage.rwx import evaluate
from tools.ci.visual_review import github
from tools.process import ToolError, exit_status

MAX_REPORT_BYTES = pr_publish.MAX_REPORT_BYTES


def unpack(artifact: github.Document, root: Path, owners: list[Owner]) -> None:
    with TemporaryDirectory() as scratch:
        archive = Path(scratch) / "lcov.zip"
        artifacts.download(artifact, archive, MAX_REPORT_BYTES)
        names = {f"{owner.flag}.lcov" for owner in owners}
        for name, data in artifacts.members(archive, names, MAX_REPORT_BYTES).items():
            root.mkdir(exist_ok=True)
            (root / name).write_bytes(data)
    try:
        validated(root, owners)
    except ToolError as error:
        raise ToolError("Invalid owner LCOV in the verified Actions artifact") from error


def main_artifact(sha: str) -> github.Document:
    name = f"main-coverage-{sha}"
    for attempt in range(100):
        runs = artifacts.runs(artifacts.MAIN_WORKFLOW, "push", sha, branch="main")
        if not runs or all(run["status"] == "completed" for run in runs):
            # A maintainer can refresh an expired baseline on main without a new commit.
            runs.extend(artifacts.runs(artifacts.MAIN_WORKFLOW, "workflow_dispatch", sha, branch="main"))
        main = [
            run
            for run in runs
            if run["head_branch"] == "main" and (run["head_repository"] or {}).get("full_name") == REPOSITORY
        ]
        for run in sorted(main, key=lambda run: int(run["id"]), reverse=True):
            if report := artifacts.find(int(run["id"]), name):
                return report  # The validated artifact can be ready before Codecov publication.
        if all(run["status"] == "completed" for run in main) and (main or attempt >= 6):
            break
        sleep(30)
    raise ToolError(f"Missing exact Main coverage for {sha}; inspect or rerun Publish Main coverage for that commit")


def gate() -> None:
    with TemporaryDirectory() as scratch:

        def baseline(sha: str) -> Path:
            root = Path(scratch) / "baseline"
            unpack(main_artifact(sha), root, list(owners_at(sha).values()))
            return root

        evaluate(os.environ, load_baseline=baseline)


def selected(run_id: int) -> bool:
    jobs = github.request(f"actions/runs/{run_id}/jobs?per_page=100")
    (job,) = [job for job in jobs["jobs"] if job["name"] == "coverage"]
    if job["conclusion"] not in ("success", "skipped"):
        raise ToolError("The Actions coverage gate neither passed nor intentionally skipped")
    return bool(job["conclusion"] == "success")


def collect() -> None:
    event = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text())
    result = artifacts.requested(os.environ["GITHUB_EVENT_NAME"], event)
    if not result:
        return
    head, requested = result
    merge = github.current_merge(head, settle=True)
    run = requested or artifacts.latest(head)
    if not merge or not run or not artifacts.current(merge, run["id"], run["run_attempt"], success=True):
        return
    if not selected(run["id"]):
        return
    report = artifacts.find(run["id"], f"pr-coverage-{merge.merge}")
    if not report:
        print("No coverage artifact for the current tested merge; rerun Repository on this PR.")
        return
    commit = github.request(f"git/commits/{merge.merge}")
    base, second_parent = [parent["sha"] for parent in commit["parents"]]
    if commit["sha"] != merge.merge or second_parent != head.head or not artifacts.SHA.fullmatch(base):
        raise ValueError("Unexpected tested merge parents")
    configured = read_owners()
    # The PR job validated the exact selected set; the privileged publisher accepts only configured LCOV names.
    with TemporaryDirectory() as scratch:
        archive = Path(scratch) / "coverage.zip"
        artifacts.download(report, archive, MAX_REPORT_BYTES)
        with ZipFile(archive) as bundle:
            owners = [configured[name.removesuffix(".lcov")] for name in bundle.namelist()]
        root = Path(os.environ["RUNNER_TEMP"]) / "pr-coverage"
        names = {f"{owner.flag}.lcov" for owner in owners}
        root.mkdir()
        for name, data in artifacts.members(archive, names, MAX_REPORT_BYTES).items():
            (root / name).write_bytes(data)
        try:
            validated(root, owners)
        except ToolError as error:
            raise ToolError("Invalid Actions PR coverage LCOV") from error
    if len(owners) < len(configured):
        codecov.wait_for_baseline(
            codecov.commits_endpoint(REPOSITORY), base, REPOSITORY, list(configured), codecov.http_get
        )
    receipt = {"id": run["id"], "attempt": run["run_attempt"]}
    if artifacts.current(merge, receipt["id"], receipt["attempt"], success=True):
        emit(
            {
                "number": str(head.number),
                "owners": json.dumps([owner.flag for owner in owners]),
                "target": json.dumps(
                    {"head": head.head, "number": head.number, "merge": merge.merge, "base": base, "actions": receipt}
                ),
            }
        )


def current_target(target: github.Document) -> github.MergeHead | None:
    pr = pr_publish.pull_head(str(target["number"]), target["head"])
    merge = target["merge"]
    if not artifacts.SHA.fullmatch(merge):
        raise ValueError("Invalid coverage merge")
    tested = github.MergeHead(pr.number, pr.head, merge)
    receipt = target["actions"]
    return tested if artifacts.current(tested, receipt["id"], receipt["attempt"], success=True) else None


def prepare(target: github.Document) -> None:
    if merge := current_target(target):
        verified = json.loads(pr_publish.prepare(merge, {}, {**os.environ, "PR_BASE": target["base"]}))
        del verified["rwx"]
        emit({"target": json.dumps(verified | {"actions": target["actions"]})})


def notify(target: github.Document) -> None:
    commit = target["commit"]
    if commit not in (target["head"], target["merge"]):
        raise ValueError("Invalid coverage notification target")
    if current_target(target):
        emit({"commit": commit})


def main() -> None:
    try:
        match sys.argv[1:]:
            case ["gate"]:
                gate()
            case [command] if command in ("collect", "prepare", "notify"):
                if (os.environ["GITHUB_REPOSITORY"], os.environ["GITHUB_REF"]) != (
                    REPOSITORY,
                    "refs/heads/main",
                ):
                    raise ToolError("PR coverage publication requires the trusted main workflow")
                if command == "collect":
                    collect()
                elif command == "prepare":
                    prepare(json.loads(os.environ["PR_TARGET"]))
                else:
                    notify(json.loads(os.environ["PR_TARGET"]))
            case _:
                raise ToolError("Expected gate, collect, prepare or notify")
    except (OSError, BadZipFile, ValueError, KeyError, TypeError) as error:
        raise ToolError(f"Invalid Actions coverage evidence ({type(error).__name__})") from error


if __name__ == "__main__":
    sys.exit(exit_status(main))
