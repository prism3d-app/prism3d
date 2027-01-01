"""Read GitHub release settings and rehearse a reviewed alpha plan without tagging or publishing."""

import argparse
import json
import re
import sys
from collections.abc import Sequence
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any

from tools import process
from tools.process import ToolError
from tools.release import ghcr, manifest, package_alpha, plan, products
from tools.workflows import load, step

SITE = "environments/site-production"
TOKEN = "CLOUDFLARE_API_TOKEN"


def metadata(path: str) -> dict[str, Any]:
    """GET only. GitHub's secret metadata endpoint never returns the secret value."""
    endpoint = f"repos/{products.REPOSITORY}/{path}"
    try:
        return manifest.document(process.output(["gh", "api", "--method", "GET", endpoint]))
    except ToolError as error:
        raise ToolError(f"Cannot verify {path}; check configuration and gh read access") from error


def variables(path: str) -> dict[str, str]:
    data = metadata(f"{path}/variables?per_page=100")
    if len(data["variables"]) != data["total_count"]:
        raise ToolError(f"Incomplete {path} variable inventory")
    return {item["name"]: item["value"] for item in data["variables"]}


def check_site_wiring() -> None:
    """An environment secret alone is insufficient if the reusable caller omits its mapping."""
    caller = load(".github/workflows/publish.yml")["jobs"]["site"]
    site = load(".github/workflows/site.yml")
    deploy = site["jobs"]["deploy"]
    reference = "${{ secrets.CLOUDFLARE_API_TOKEN }}"
    if (
        caller["uses"] != "./.github/workflows/site.yml"
        or caller.get("secrets") != {TOKEN: reference}
        or site["on"]["workflow_call"].get("secrets") != {TOKEN: {"required": True}}
        or deploy.get("environment") != "site-production"
        or step(deploy, step_id="pages")["env"].get(TOKEN) != reference
    ):
        raise ToolError("Check the named Pages secret handoff from publish.yml to site-production")


def check_site_protection() -> None:
    environment = metadata(SITE)
    if (environment.get("deployment_branch_policy") or {}).get("custom_branch_policies") is not True:
        raise ToolError("site-production needs a release tag policy")
    if not any(
        rule["type"] == "required_reviewers" and rule.get("reviewers") for rule in environment["protection_rules"]
    ):
        raise ToolError("site-production needs a deployment reviewer")
    policies = metadata(f"{SITE}/deployment-branch-policies?per_page=100")
    allowed = sorted((p["type"], p["name"]) for p in policies["branch_policies"])
    if len(allowed) != policies["total_count"] or allowed not in (
        [("tag", "v*")],
        [("branch", "main"), ("tag", "v*")],
    ):
        raise ToolError("Restrict site-production to v* tags and, for site-only deployments, main")


def check_pages() -> None:
    check_site_wiring()
    check_site_protection()
    config = variables(SITE)
    if config.get("PAGES_PROJECT") != "prism3d-live" or not re.fullmatch(
        "[0-9a-f]{32}", config.get("CLOUDFLARE_ACCOUNT_ID", "")
    ):
        raise ToolError("Check site-production PAGES_PROJECT and CLOUDFLARE_ACCOUNT_ID")
    if metadata(f"{SITE}/secrets/{TOKEN}").get("name") != TOKEN:
        raise ToolError(f"Missing {TOKEN} in site-production")


def check_tags() -> None:
    """A failed or unpublished tag still reserves its version."""
    local = process.output(["git", "for-each-ref", "--format=%(objectname)%09%(refname)", "refs/tags/v*"])
    remote = process.output(["git", "ls-remote", "--refs", products.SOURCE, "refs/tags/v*"])
    if sorted(local.splitlines()) != sorted(remote.splitlines()):
        raise ToolError("Local release tags differ from GitHub; fetch and review the tags before planning")


def check_settings() -> None:
    config = variables("actions")
    if config.get("GHCR_PUBLISH") != "true":
        raise ToolError("GHCR_PUBLISH is not enabled; the tag would not start the publisher")
    if metadata("immutable-releases").get("enabled") is not True:
        raise ToolError("Enable immutable GitHub releases before tagging")
    if config.get("SITE_PUBLISH") == "true":
        if config.get("PRISM3D_SITE_STAGE") == "beta":
            raise ToolError("Beta site guides require a published beta or stable release, not this alpha")
        check_pages()
        print("Pages: protected environment, configuration and token name verified (not token validity).")
    elif config.get("SITE_PUBLISH", "false") == "false":
        print("Pages: SITE_PUBLISH is off; the alpha will not deploy the site.")
    else:
        raise ToolError("Expected SITE_PUBLISH to be true, false or unset")


def check_packages(candidate: plan.Plan) -> None:
    review = candidate.review
    version = ghcr.version_for(f"refs/tags/{review['tag']}", review["sha"])
    with TemporaryDirectory() as directory:
        package_alpha.package(version, directory, units=candidate.units)
        downloads = manifest.staged_downloads(version, candidate.units, Path(directory))
        print(f"Verified {len(downloads)} staged downloads and their checksums.")
    for arch in ghcr.ARCHES:
        recipe = ghcr.bake(version, review["sha"], arch, candidate.units)
        # Never give Docker an image exporter, even when running a syntax check.
        for target in recipe["target"].values():
            target["output"] = ["type=cacheonly"]
        process.run(["docker", "buildx", "bake", "--check", "-f", "-"], stdin=json.dumps(recipe))


def preflight(path: Path) -> None:
    try:
        sha = plan.reviewed_source()
        review = manifest.document(path.read_text(encoding="utf-8"))
        check_tags()
        candidate = plan.verify_review(review, sha)
        check_settings()
        check_packages(candidate)
        print(f"Preflight passed for {review['tag']} at {sha}. No tag reserved or release published.")
    except (KeyError, TypeError, ValueError, OSError) as error:
        raise ToolError(f"Invalid or missing preflight input: {type(error).__name__}") from error


def main(argv: Sequence[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--github", required=True, action="store_true", help="read release history and configuration")
    parser.add_argument("plan", type=Path, help="reviewed JSON from tools.release.plan --github --notes FILE --json")
    args = parser.parse_args(argv)
    return process.exit_status(lambda: preflight(args.plan))


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
