"""Collect RWX's exact PR coverage as data for the trusted Codecov publisher."""

import json
import os
import re
import resource
import shutil
import sys
import tarfile
from collections.abc import Mapping, Sequence
from pathlib import Path
from tempfile import TemporaryDirectory

from tools.ci.coverage import codecov
from tools.ci.coverage.from_rwx import REPOSITORY, RWX_URL
from tools.ci.coverage.owners import Owner, read_owners, select
from tools.ci.coverage.reports import validated
from tools.ci.visual_review import evidence, github
from tools.ci.visual_review.github import MergeHead, PullHead, Target
from tools.process import ToolError, exit_status, output, run

MAX_REPORT_BYTES = 256 * 1024 * 1024
SHA = re.compile(r"[0-9a-f]{40}")
StatusKey = tuple[str, int]


class CoverageEvidenceError(ToolError):
    """A successful RWX run did not produce valid evidence for this PR."""


def tested_base(pr: Target, root: Path) -> str | None:
    receipt = evidence.download(pr, root, "selection", "merge")
    if receipt.stat().st_size > 256:
        raise ValueError
    merge, base, head = receipt.read_text(encoding="ascii").split()
    if head != pr.head or not all(SHA.fullmatch(sha) for sha in (merge, base)):
        raise ValueError
    if merge != pr.merge:
        print("RWX tested an older merge; no coverage published. Rerun RWX for the current merge.")
        return None
    # Check both parents against GitHub. The artifact isn't authoritative.
    commit = github.request(f"git/commits/{pr.merge}")
    if commit["sha"] != pr.merge or [parent["sha"] for parent in commit["parents"]] != [base, pr.head]:
        raise ValueError
    return base


def selection(pr: Target, root: Path) -> str:
    receipt = evidence.download(pr, root, "selection", "selection")
    if receipt.stat().st_size > 64 * 1024:
        raise ValueError
    (owners,) = [
        line.removeprefix("coverage-owners=")
        for line in receipt.read_text(encoding="utf-8").splitlines()
        if line.startswith("coverage-owners=")
    ]
    return owners


def coverage_flags(pr: Target, result: github.Document, root: Path) -> str | None:
    flags = selection(pr, root)
    keys = ("coverage", "coverage-gate")
    if json.loads(flags) != []:
        for key in keys:
            evidence.require_task(result, key)
        return flags
    if any(task["Key"] in keys for task in result["Tasks"]):
        raise ValueError
    print("RWX selected no PR coverage to publish")
    return None


def copy_report(bundle: tarfile.TarFile, entry: tarfile.TarInfo, destination: Path) -> None:
    if entry.type not in (tarfile.REGTYPE, tarfile.AREGTYPE):
        raise ValueError
    source = bundle.extractfile(entry)
    if source is None:
        raise ValueError
    with source, destination.open("xb") as target:
        shutil.copyfileobj(source, target)


def unpack(archive: Path, root: Path, owners: Sequence[Owner]) -> None:
    """Copy only the selected LCOV files; never extract archive paths, links or permissions."""
    expected = {f"{owner.flag}.lcov" for owner in owners}
    root.mkdir()
    size = 0
    with tarfile.open(archive, mode="r|*") as bundle:
        for entry in bundle:
            name = entry.name.removeprefix("./")
            if entry.isdir() and name == ".":
                continue
            size += entry.size
            if name not in expected or size > MAX_REPORT_BYTES:
                raise ValueError
            expected.remove(name)
            copy_report(bundle, entry, root / name)
    if expected:
        raise ValueError
    validated(root, owners)


def collect(pr: Target, result: github.Document, reports: Path) -> dict[str, str]:
    """Require a successful, non-targeted run and fresh coverage assembly and gate."""
    try:
        if result["Status"]["Result"] != "succeeded":
            print("RWX did not succeed; no coverage published")
            return {}
        evidence.require_task(result, "selection")
        with TemporaryDirectory() as directory:
            root = Path(directory)
            if (base := tested_base(pr, root)) is None:
                return {}
            if (flags := coverage_flags(pr, result, root)) is None:
                return {}
            configured = read_owners()
            archive = evidence.download(pr, root, "coverage", "owner-reports")
            try:
                owners = select(flags, configured)
                unpack(archive, reports, owners)
            except ToolError as error:
                # Validation can include raw report data. Never echo it.
                raise ToolError("Invalid RWX PR coverage reports; inspect coverage/owner-reports on RWX") from error
    except (OSError, tarfile.TarError, ValueError, KeyError, TypeError, OverflowError) as error:
        raise CoverageEvidenceError(
            "Invalid or missing RWX PR coverage evidence; inspect the linked run and its artifacts"
        ) from error

    if len(owners) < len(configured):
        codecov.wait_for_baseline(
            codecov.commits_endpoint(REPOSITORY), base, REPOSITORY, list(configured), codecov.http_get
        )
    return {
        "number": str(pr.number),
        "head": pr.head,
        "merge": pr.merge,
        "base": base,
        "owners": json.dumps([owner.flag for owner in owners]),
    }


def write_outputs(env: Mapping[str, str], values: Mapping[str, str]) -> None:
    with Path(env["GITHUB_OUTPUT"]).open("a", encoding="utf-8") as outputs:
        for key, value in values.items():
            print(f"{key}={value}", file=outputs)


def index_merge(pr: MergeHead, root: Path, env: Mapping[str, str]) -> tuple[str, str]:
    """Index the tested tree without checking it out, and return the merge and head tree IDs."""
    withheld = {"GITHUB_TOKEN", "ACTIONS_ID_TOKEN_REQUEST_TOKEN", "ACTIONS_ID_TOKEN_REQUEST_URL"}
    git_env = {key: value for key, value in env.items() if key not in withheld}
    git = ["git", "-C", str(root)]
    root.mkdir()
    run([*git, "init", "-q", "--template="], env=git_env)
    run(
        [
            *git,
            "fetch",
            "--depth=2",
            "--filter=blob:none",
            "--no-tags",
            f"https://github.com/{REPOSITORY}.git",
            f"refs/pull/{pr.number}/merge",
        ],
        env=git_env,
    )
    if output([*git, "rev-parse", "FETCH_HEAD"], env=git_env).strip() != pr.merge:
        raise ToolError("Could not index the tested merge for Codecov")
    run([*git, "read-tree", pr.merge], env=git_env)
    trees = [f"{sha}^{{tree}}" for sha in (pr.merge, pr.head)]
    merge_tree, head_tree = output([*git, "rev-parse", *trees], env=git_env).split()
    return merge_tree, head_tree


def report_commit(pr: MergeHead, base: str, trees: tuple[str, str]) -> str:
    """Codecov comments use the PR head. Only reuse merge LCOV for an identical comparison."""
    merge_tree, head_tree = trees
    if merge_tree == head_tree:
        comparison = github.request(f"compare/{base}...{pr.head}?per_page=1&page=2")
        if comparison["merge_base_commit"]["sha"] == base:
            print(f"Codecov PR #{pr.number}: tested merge and PR head match; publishing coverage on {pr.head}")
            return pr.head
    print(f"Codecov PR #{pr.number}: publishing the tested merge only; update the branch for a Codecov comment")
    return pr.merge


def publication_target(pr: MergeHead, env: Mapping[str, str]) -> str:
    base = env["PR_BASE"]
    if not SHA.fullmatch(base):
        raise ValueError
    network = Path(env["RUNNER_TEMP"]) / "pr-coverage-tree"
    commit = report_commit(pr, base, index_merge(pr, network, env))
    return json.dumps(
        {
            "commit": commit,
            "merge": pr.merge,
            "base": base,
            "head": pr.head,
            "number": str(pr.number),
            "branch": f"pr{pr.number}:main",
            "network": str(network),
        }
    )


def prepare(pr: MergeHead, receipt: github.Document, env: Mapping[str, str]) -> str:
    return json.dumps(json.loads(publication_target(pr, env)) | {"rwx": receipt})


def pull_head(number: str, head: str) -> PullHead:
    pr = PullHead(int(number), head)
    if pr.number <= 0 or not SHA.fullmatch(pr.head):
        raise ValueError
    return pr


def status_request(event: github.Document) -> tuple[PullHead, StatusKey] | None:
    """A completed RWX status identifies a run, not necessarily a unique PR by SHA."""
    sender = event.get("sender") or {}
    if (event.get("context"), event.get("state"), sender.get("login")) != (github.RWX_CHECK, "success", github.RWX_BOT):
        return None
    run_id = github.rwx_run_id(event.get("target_url"))
    if not run_id or not SHA.fullmatch(event.get("sha", "")):
        raise ValueError
    result = evidence.run_result(run_id)
    return pull_head(result["Init"]["pr-number"], event["sha"]), (run_id, int(event["id"]))


def publication_request(name: str, event: github.Document) -> tuple[PullHead, StatusKey | None] | None:
    if name == "status":
        return status_request(event)
    if name != "workflow_dispatch":
        raise ToolError("Unexpected PR coverage workflow event")
    if manual := github.discover(name, event):
        number, head = manual
        return pull_head(str(number), head), None
    return None


def requested_run(name: str, event: github.Document) -> evidence.LinkedRun | None:
    if (request := publication_request(name, event)) is None:
        return None
    pr, event_status = request
    merge = github.current_merge(pr, settle=True)
    latest = evidence.latest_run(merge) if merge else None
    if latest and latest.terminal and event_status in (None, (latest.target.run_id, latest.status_id)):
        return latest
    print(f"PR #{pr.number}: no matching completed RWX run for the current merge; no coverage published")
    return None


def collect_request(env: Mapping[str, str]) -> None:
    if not env.get("RWX_ACCESS_TOKEN"):
        raise ToolError("Set RWX_ACCESS_TOKEN (run:read) in the main-coverage environment")
    resource.setrlimit(resource.RLIMIT_FSIZE, (MAX_REPORT_BYTES, MAX_REPORT_BYTES))
    event = json.loads(Path(env["GITHUB_EVENT_PATH"]).read_text())
    if selected := requested_run(env["GITHUB_EVENT_NAME"], event):
        target = selected.target
        print(f"PR #{target.number} RWX coverage: {RWX_URL}{target.run_id} for merge {target.merge}", flush=True)
        if reports := collect(target, selected.result, Path(env["RUNNER_TEMP"]) / "pr-coverage"):
            receipt = {"id": selected.status_id, "run": target.run_id, "unrelated": selected.unrelated}
            write_outputs(env, reports | {"receipt": json.dumps(receipt)})


def current(pr: MergeHead, receipt: github.Document) -> bool:
    if github.current_merge(pr, settle=True) != pr:
        print("The PR closed or its tested merge changed; not publishing stale coverage")
        return False
    # This job has no RWX credential. Ignore only runs the collector proved
    # belong to another PR, not a newly observed same-head run of unknown origin.
    unrelated = set(receipt["unrelated"])
    for candidate, state, status_id in github.candidates(pr):
        if candidate.run_id in unrelated:
            continue
        if (candidate.run_id, state, status_id) == (receipt["run"], "success", receipt["id"]):
            return True
        break
    print("The RWX success status is no longer current; not publishing stale coverage")
    return False


def prepare_request(env: Mapping[str, str]) -> None:
    pr = pull_head(env["PR_NUMBER"], env["PR_HEAD"])
    merge = MergeHead(pr.number, pr.head, env["PR_MERGE"])
    receipt = json.loads(env["RWX_RECEIPT"])
    if current(merge, receipt):
        write_outputs(env, {"target": prepare(merge, receipt, env)})


def notification_target(env: Mapping[str, str]) -> None:
    """Authorize notification for the exact commit selected at upload, never a new target."""
    target = json.loads(env["PR_TARGET"])
    pr = pull_head(target["number"], target["head"])
    merge = MergeHead(pr.number, pr.head, target["merge"])
    commit = target["commit"]
    if not SHA.fullmatch(merge.merge) or commit not in (pr.head, merge.merge):
        raise ValueError
    if current(merge, target["rwx"]):
        write_outputs(env, {"commit": commit})


def execute(command: str, env: Mapping[str, str]) -> None:
    if (env.get("GITHUB_REPOSITORY"), env.get("GITHUB_REF")) != (REPOSITORY, "refs/heads/main"):
        raise ToolError("PR coverage publication requires the trusted main workflow")
    match command:
        case "collect":
            collect_request(env)
        case "prepare":
            prepare_request(env)
        case "notification-target":
            notification_target(env)
        case _:
            raise ToolError("Expected collect, prepare, or notification-target")


def main() -> None:
    try:
        (command,) = sys.argv[1:]
        execute(command, os.environ)
    except (OSError, ValueError, KeyError, TypeError) as error:
        raise ToolError(f"Could not read trusted PR coverage inputs: {type(error).__name__}") from error


if __name__ == "__main__":
    sys.exit(exit_status(main))
