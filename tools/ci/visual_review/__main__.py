"""Discover the current GitHub PR for the trusted fork Semgrep workflow."""

import json
import os
import sys
from collections.abc import Sequence
from pathlib import Path

from tools.ci import REPOSITORY
from tools.ci.visual_review import github
from tools.process import ToolError, exit_status


def discover() -> None:
    try:
        if (os.environ["GITHUB_REPOSITORY"], os.environ["GITHUB_REF"]) != (REPOSITORY, "refs/heads/main"):
            raise ToolError("Visual review: expected a trusted main workflow")
        event = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text())
        if target := github.discover(os.environ["GITHUB_EVENT_NAME"], event):
            number, head = target
            with Path(os.environ["GITHUB_OUTPUT"]).open("a") as destination:
                print(f"number={number}", file=destination)
                print(f"head={head}", file=destination)
    except github.INVALID as error:
        raise ToolError(f"Visual review: {type(error).__name__} processing GitHub event") from error


def main(argv: Sequence[str]) -> int:
    if argv != ["discover"]:
        return 2
    return exit_status(discover)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
