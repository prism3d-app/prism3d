"""Read GitHub metadata and publish a PR comment and advisory check via the Actions app."""

import json
import os
import re
from dataclasses import dataclass
from http.client import HTTPException, HTTPSConnection
from time import sleep
from typing import Any
from urllib.parse import quote

from tools.ci import REPOSITORY
from tools.ci.visual_review.rules import Review
from tools.process import ToolError

Document = dict[str, Any]
MAX_RESPONSE = 8 * 1024 * 1024
CHECK = "Visual review"
PUBLISHED = "Visual review published"
MARKER = "<!-- prism3d-visual-review -->"
INVALID = (OSError, HTTPException, LookupError, TypeError, ValueError, AttributeError, RecursionError, OverflowError)


def send(path: str, method: str = "GET", payload: Document | None = None) -> Document | list[Document]:
    return api(f"/repos/{REPOSITORY}/{path}", method, payload)


def api(path: str, method: str, payload: Document | None) -> Document | list[Document]:
    """Fixed host, no redirects. Neither response bodies nor headers belong in job logs."""
    connection = HTTPSConnection("api.github.com", timeout=20)
    headers = {
        "Authorization": f"Bearer {os.environ['GITHUB_TOKEN']}",
        "User-Agent": "prism3d-visual-review",
        "Content-Type": "application/json",
    }
    try:
        connection.request(method, path, json.dumps(payload) if payload else None, headers)
        response = connection.getresponse()
        data = response.read(MAX_RESPONSE + 1)
        if response.status not in (200, 201) or len(data) > MAX_RESPONSE:
            raise ToolError(f"Visual review: GitHub {method} failed or exceeded size limit ({response.status})")
        result: Document | list[Document] = json.loads(data)
        return result
    finally:
        connection.close()


def request(path: str) -> Document:
    result = send(path)
    if not isinstance(result, dict):
        raise ValueError
    return result


def listing(path: str) -> list[Document]:
    result = send(path)
    if not isinstance(result, list):
        raise ValueError
    return result


def eligible(pr: Document) -> bool:
    return pr["state"] == "open" and pr["base"]["ref"] == "main" and pr["head"]["repo"] is not None


def for_head(head: str, branch: str, repository: str) -> int | None:
    if not re.fullmatch("[0-9a-f]{40}", head):
        return None
    pulls = listing(f"commits/{head}/pulls?per_page=100")
    numbers = [
        int(pr["number"])
        for pr in pulls
        if eligible(pr)
        and (pr["head"]["sha"], pr["head"]["ref"], pr["head"]["repo"]["full_name"]) == (head, branch, repository)
    ]
    return numbers[0] if len(numbers) == 1 else None


def current_head(number: int) -> str | None:
    pr = request(f"pulls/{number}")
    return str(pr["head"]["sha"]) if eligible(pr) else None


@dataclass(frozen=True)
class PullHead:
    number: int
    head: str


def manual_head(event: Document) -> PullHead:
    raw = event["inputs"]["pr_number"]
    if not re.fullmatch("[1-9][0-9]*", raw):
        raise ToolError("Enter a pull request number")
    number = int(raw)
    if head := current_head(number):
        return PullHead(number, head)
    raise ToolError("Expected an open PR to main")


@dataclass(frozen=True)
class MergeHead(PullHead):
    merge: str


def matching_head(pr: PullHead, data: Document) -> bool:
    return eligible(data) and data["head"]["sha"] == pr.head


def merge_response(pr: PullHead, *, settle: bool) -> Document:
    path = f"pulls/{pr.number}"
    data = request(path)
    if not settle:
        return data
    # GitHub computes mergeability asynchronously. Only retry an open, unchanged PR
    # whose result is unknown, never a known conflict or a superseded head.
    for _ in range(3):
        if not matching_head(pr, data) or data["mergeable"] is not None:
            return data
        sleep(2)
        data = request(path)
    if matching_head(pr, data) and data["mergeable"] is None:
        raise ToolError(f"GitHub has not computed mergeability for PR #{pr.number}; retry publication")
    return data


def current_merge(pr: PullHead, *, settle: bool = False) -> MergeHead | None:
    data = merge_response(pr, settle=settle)
    sha = data["merge_commit_sha"]
    if (
        matching_head(pr, data)
        and data["mergeable"] is True
        and isinstance(sha, str)
        and re.fullmatch("[0-9a-f]{40}", sha)
    ):
        return MergeHead(pr.number, pr.head, sha)
    return None


@dataclass(frozen=True)
class Target(MergeHead):
    run_id: int
    attempt: int

    @property
    def attempt_url(self) -> str:
        return f"https://github.com/{REPOSITORY}/actions/runs/{self.run_id}/attempts/{self.attempt}"

    @property
    def receipt_summary(self) -> str:
        # GitHub replaces details_url with the Actions check URL. The summary survives a round trip.
        return f"Published the advisory Visual review check and PR comment for [this CI attempt]({self.attempt_url})."


def linked(pr: Target) -> Document:
    """Use GitHub's Development links, not arbitrary URLs or mentions in the description."""
    query = """
        query($owner:String!, $name:String!, $number:Int!) {
          repository(owner:$owner,name:$name) {
            pullRequest(number:$number) {
              headRefOid body
              closingIssuesReferences(first:2) { totalCount nodes { number repository { nameWithOwner } } }
            }
          }
        }
    """
    owner, name = REPOSITORY.split("/")
    variables = {"owner": owner, "name": name, "number": pr.number}
    data = api("/graphql", "POST", {"query": query, "variables": variables})
    if not isinstance(data, dict) or data.get("errors"):
        raise ValueError
    pull: Document = data["data"]["repository"]["pullRequest"]
    if pull["headRefOid"] != pr.head:
        raise ValueError
    return pull


def comments(number: int) -> list[Document]:
    entries: list[Document] = []
    for page in range(1, 11):
        batch = listing(f"issues/{number}/comments?per_page=100&page={page}")
        entries.extend(batch)
        if len(batch) < 100:
            return entries
    raise ToolError("Visual review: too many comments to identify the existing review safely")


def existing(entries: list[Document]) -> int | None:
    for entry in entries:
        if entry["user"]["login"] == "github-actions[bot]" and entry["body"].startswith(MARKER):
            return int(entry["id"])
    return None


def check_id(pr: MergeHead, name: str) -> str:
    return f"{name.lower().replace(' ', '-')}-{pr.number}"


def find_check(pr: MergeHead, name: str) -> Document | None:
    runs = request(f"commits/{pr.merge}/check-runs?check_name={quote(name)}&filter=all&per_page=100")
    checks: list[Document] = runs["check_runs"]
    for check in checks:
        if check["app"]["slug"] == "github-actions" and check["external_id"] == check_id(pr, name):
            return check
    return None


def published(pr: Target) -> bool:
    check = find_check(pr, PUBLISHED)
    return bool(
        check and check.get("conclusion") == "success" and check.get("output", {}).get("summary") == pr.receipt_summary
    )


def publish_check(pr: MergeHead, name: str, conclusion: str, title: str, summary: str) -> None:
    payload: Document = {
        "name": name,
        "external_id": check_id(pr, name),
        "status": "completed",
        "conclusion": conclusion,
        "output": {"title": title, "summary": summary},
    }
    if check := find_check(pr, name):
        send(f"check-runs/{int(check['id'])}", "PATCH", payload)
    else:
        send("check-runs", "POST", payload | {"head_sha": pr.merge})


def publish(pr: Target, review: Review, body: str, comment: int | None) -> bool:
    merge = MergeHead(pr.number, pr.head, pr.merge)
    if current_merge(pr) != merge:
        return False
    publish_check(pr, CHECK, review.verdict.value, f"{CHECK}: {review.verdict.name.lower()}", body)
    message = {"body": f"{MARKER}\n{body}"}
    if comment:
        send(f"issues/comments/{comment}", "PATCH", message)
    else:
        send(f"issues/{pr.number}/comments", "POST", message)
    if current_merge(pr) != merge:
        return False
    publish_check(pr, PUBLISHED, "success", PUBLISHED, pr.receipt_summary)
    return True
