"""Read the tested merge and token changes from GitHub to classify a verified visual report."""

import base64
import json

from tools.ci.visual_review import github, judge
from tools.ci.visual_review.figma import TokenDiff
from tools.ci.visual_review.github import Target
from tools.ci.visual_review.prompt import patch_for
from tools.ci.visual_review.report import Report
from tools.ci.visual_review.rules import Design, Review, classify
from tools.design.figma_tokens import SIZE_GROUPS, TokenFormatError, Tokens, from_text, to_text
from tools.design.token_outputs import EXPORT
from tools.process import ToolError

INVALID = (*github.INVALID, TokenFormatError, ToolError)


def merge_files(pr: Target, base: str) -> dict[str, str]:
    """GitHub compares a merge commit to its first parent."""
    files: dict[str, str] = {}
    for page in range(1, 31):
        commit = github.request(f"commits/{pr.merge}?per_page=100&page={page}")
        if [p["sha"] for p in commit["parents"]] != [base, pr.head]:
            raise ValueError
        files.update({entry["filename"]: patch_for(entry) for entry in commit["files"]})
        files.update({entry["previous_filename"]: "" for entry in commit["files"] if "previous_filename" in entry})
        if len(commit["files"]) < 100:
            return files
    raise ValueError  # GitHub truncates at 3,000. Never rely on a partial file list.


def tokens(sha: str) -> Tokens:
    content = github.request(f"contents/{EXPORT}?ref={sha}")
    if content["encoding"] != "base64" or content["size"] > 128 * 1024:
        raise ValueError
    raw = base64.b64decode(content["content"]).decode()
    parsed = from_text(raw)
    # from_text assumes generated units (px, not e.g. rem). Do not silently
    # substitute them for a different unit supplied in a PR.
    actual, canonical = json.loads(raw), json.loads(to_text(parsed))
    if any(actual[key] != canonical[key] for key in ("color", "type", *SIZE_GROUPS)):
        raise ValueError
    return parsed


def design(merge: str, base: str, files: set[str]) -> Design:
    if str(EXPORT) in files:
        return TokenDiff(tokens(base), tokens(merge)).match
    return lambda _: None


def classify_report(pr: Target, report: Report, base: str, patches: dict[str, str], intended: dict[str, str]) -> Review:
    if not report.changes:
        return Review()
    files = set(patches)
    match = design(pr.merge, base, files)
    rules = Review(tuple(classify(change, match, files, intended) for change in report.changes))
    return rules.judged(lambda code: judge.advise(pr, code, patches, report.images))
