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
from tools.ci.coverage.owners import Owner, owners_at, read_owners, select
from tools.ci.coverage.reports import validated
from tools.ci.coverage.rwx import evaluate
from tools.ci.visual_review import github
from tools.process import ToolError, exit_status

MAX_REPORT_BYTES = pr_publish.MAX_REPORT_BYTES


def unpack(artifact: github.Document, root: Path, owners: list[Owner] | None = None) -> list[Owner]:
    """Main requires every owner; a successful PR can provide a subset of trusted owner names."""
    with TemporaryDirectory() as scratch:
        archive = Path(scratch) / "lcov.zip"
        artifacts.download(artifact, archive, MAX_REPORT_BYTES)
        if owners is None:
            configured = read_owners()
            with ZipFile(archive) as bundle:
                owners = [configured[name.removesuffix(".lcov")] for name in bundle.namelist()]
        names = {f"{owner.flag}.lcov" for owner in owners}
        root.mkdir()
        for name, data in artifacts.members(archive, names, MAX_REPORT_BYTES).items():
            (root / name).write_bytes(data)
    try:
        validated(root, owners)
    except ToolError as error:
        raise ToolError("Invalid owner LCOV in the verified Actions artifact") from error
    return owners


def main_runs(sha: str) -> list[github.Document]:
    runs = artifacts.runs(artifacts.MAIN_WORKFLOW, "push", sha, branch="main")
    if not runs or all(run["status"] == "completed" for run in runs):
        # A maintainer can refresh an expired baseline on main without a new commit.
        runs.extend(artifacts.runs(artifacts.MAIN_WORKFLOW, "workflow_dispatch", sha, branch="main"))
    return [
        run
        for run in runs
        if run["head_branch"] == "main" and (run["head_repository"] or {}).get("full_name") == REPOSITORY
    ]


def main_artifact(sha: str) -> github.Document:
    name = f"main-coverage-{sha}"
    for attempt in range(100):
        main = main_runs(sha)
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


def current_measurement() -> tuple[github.MergeHead, github.Document] | None:
    event = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text())
    result = artifacts.requested(os.environ["GITHUB_EVENT_NAME"], event)
    if not result:
        return None
    head, requested = result
    merge = github.current_merge(head, settle=True)
    run = requested or artifacts.latest(head)
    if not merge or not run or not artifacts.current(merge, run["id"], run["run_attempt"], success=True):
        return None
    if not selected(run["id"]):
        return None
    return merge, run


def tested_base(merge: github.MergeHead) -> str:
    commit = github.request(f"git/commits/{merge.merge}")
    base, second_parent = [parent["sha"] for parent in commit["parents"]]
    if commit["sha"] != merge.merge or second_parent != merge.head or not artifacts.SHA.fullmatch(base):
        raise ValueError("Unexpected tested merge parents")
    return str(base)


def collect() -> None:
    if not (measurement := current_measurement()):
        return
    merge, run = measurement
    report = artifacts.find(run["id"], f"pr-coverage-{merge.merge}")
    if not report:
        print("No coverage artifact for the current tested merge; rerun CI on this PR.")
        return
    base = tested_base(merge)
    configured = read_owners()
    owners = unpack(report, Path(os.environ["RUNNER_TEMP"]) / "pr-coverage")
    if len(owners) < len(configured):
        codecov.wait_for_baseline(
            codecov.commits_endpoint(REPOSITORY), base, REPOSITORY, list(configured), codecov.http_get
        )
    receipt = {"id": run["id"], "attempt": run["run_attempt"]}
    if artifacts.current(merge, receipt["id"], receipt["attempt"], success=True):
        emit(
            {
                "number": str(merge.number),
                "owners": json.dumps([owner.flag for owner in owners]),
                "target": json.dumps(
                    {"head": merge.head, "number": merge.number, "merge": merge.merge, "base": base, "actions": receipt}
                ),
            }
        )


def direct_merge() -> github.MergeHead:
    """Only same-repository pull requests can publish from the in-progress CI run."""
    event = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text())
    pull = event["pull_request"]
    if (
        os.environ["GITHUB_EVENT_NAME"] != "pull_request"
        or os.environ["GITHUB_ACTOR"] == "dependabot[bot]"
        or pull["head"]["repo"]["full_name"] != REPOSITORY
        or (pull["base"]["repo"]["full_name"], pull["base"]["ref"]) != (REPOSITORY, "main")
        or os.environ["GITHUB_REF"] != f"refs/pull/{pull['number']}/merge"
    ):
        raise ToolError("Expected a same-repository CI pull request to main")
    return github.MergeHead(pull["number"], pull["head"]["sha"], os.environ["GITHUB_SHA"])


def current_direct(merge: github.MergeHead) -> bool:
    if merge != direct_merge() or github.current_merge(merge, settle=True) != merge:
        return False
    run = artifacts.latest(merge)
    return bool(
        run
        and run["status"] == "in_progress"
        and run["id"] == int(os.environ["GITHUB_RUN_ID"])
        and run["run_attempt"] == int(os.environ["GITHUB_RUN_ATTEMPT"])
    )


def direct() -> None:
    merge = direct_merge()
    if not current_direct(merge):
        return
    artifact = artifacts.find(int(os.environ["GITHUB_RUN_ID"]), f"pr-coverage-{merge.merge}")
    if not artifact:
        raise ToolError("Missing owner reports for the successful coverage job")
    configured = read_owners()
    owners = select(os.environ["COVERAGE_OWNERS"], configured)
    unpack(artifact, Path(os.environ["RUNNER_TEMP"]) / "pr-coverage", owners)
    base = tested_base(merge)
    if len(owners) < len(configured):
        codecov.wait_for_baseline(
            codecov.commits_endpoint(REPOSITORY), base, REPOSITORY, list(configured), codecov.http_get
        )
    if current_direct(merge):
        emit({"owners": json.dumps([owner.flag for owner in owners]), "target": publication_target(merge, base)})


def current_target(target: github.Document) -> github.MergeHead | None:
    pr = pr_publish.pull_head(str(target["number"]), target["head"])
    merge = target["merge"]
    if not artifacts.SHA.fullmatch(merge):
        raise ValueError("Invalid coverage merge")
    tested = github.MergeHead(pr.number, pr.head, merge)
    if os.environ["GITHUB_EVENT_NAME"] == "pull_request":
        return tested if current_direct(tested) else None
    receipt = target["actions"]
    return tested if artifacts.current(tested, receipt["id"], receipt["attempt"], success=True) else None


def publication_target(merge: github.MergeHead, base: str) -> str:
    return pr_publish.publication_target(merge, {**os.environ, "PR_BASE": base})


def prepare(target: github.Document) -> None:
    if merge := current_target(target):
        verified = json.loads(publication_target(merge, target["base"]))
        emit({"target": json.dumps(verified | {"actions": target["actions"]})})


def notify(target: github.Document) -> None:
    commit = target["commit"]
    if commit not in (target["head"], target["merge"]):
        raise ValueError("Invalid coverage notification target")
    if current_target(target):
        emit({"commit": commit})


def publish(command: str) -> None:
    if os.environ["GITHUB_REPOSITORY"] != REPOSITORY:
        raise ToolError("Unexpected repository for PR coverage")
    event = os.environ["GITHUB_EVENT_NAME"]
    if event == "pull_request":
        if command not in ("direct", "notify"):
            raise ToolError("Only direct Codecov publication is allowed from CI")
    elif os.environ["GITHUB_REF"] != "refs/heads/main" or event not in ("workflow_run", "workflow_dispatch"):
        raise ToolError("Coverage recovery requires the trusted main workflow")
    dispatch(command)


def dispatch(command: str) -> None:
    if command == "direct":
        direct()
    elif command == "collect":
        collect()
    elif command == "prepare":
        prepare(json.loads(os.environ["PR_TARGET"]))
    elif command == "notify":
        notify(json.loads(os.environ["PR_TARGET"]))
    else:
        raise ToolError("Expected gate, direct, collect, prepare or notify")


def main() -> None:
    try:
        (command,) = sys.argv[1:]
        if command == "gate":
            gate()
        else:
            publish(command)
    except (OSError, BadZipFile, ValueError, KeyError, TypeError) as error:
        raise ToolError(f"Invalid Actions coverage evidence ({type(error).__name__})") from error


if __name__ == "__main__":
    sys.exit(exit_status(main))
