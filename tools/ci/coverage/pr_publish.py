"""Index the tested merge from GitHub and select the exact Codecov publication target."""

import json
from collections.abc import Mapping
from pathlib import Path

from tools.ci import REPOSITORY
from tools.ci.actions_artifacts import SHA
from tools.ci.visual_review import github
from tools.ci.visual_review.github import MergeHead, PullHead
from tools.process import ToolError, output, run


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


def publication_target(pr: MergeHead, base: str, env: Mapping[str, str]) -> str:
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


def pull_head(number: str, head: str) -> PullHead:
    pr = PullHead(int(number), head)
    if pr.number <= 0 or not SHA.fullmatch(pr.head):
        raise ValueError
    return pr
