"""Prepare only the pinned, signed Workshop baseline for the rename proof."""

import json
import tarfile
from pathlib import Path

from tools.process import ROOT, ToolError, run
from tools.release import products
from tools.release.manifest import document, sha256

VERSION = "2026.12.0-alpha.2"
REPOSITORY = "prism3d-app/prism3d"
REGISTRY = "ghcr.io/prism3d-app"
OVERLAY = "e2e/workspace-upgrade.compose.yaml"
ARCHIVE = f"prism3d-compose-{VERSION}.tar.gz"
PINS = {
    ARCHIVE: "sha256:5b744c7859c26823bc300da907b336894320a82b0e7a9c70e9856fcf55f67f46",
    "digests.json": "sha256:e59c386b65753d696a193e2f680c8bd703c47f7ad3686e8c451f4b03be86bd28",
}


def candidate_image(project: str) -> str:
    """Build under the repository name that the candidate release would publish."""
    for image in products.images(frozenset({"workshop"})):
        if image.target == "projects":
            return image.reference(project)
    raise ToolError("Workshop release inventory has no Projects build target")


def prepare(directory: Path) -> tuple[tuple[str, ...], str]:
    """Verify bytes before extraction and identify the two published OCI indexes."""
    command: list[str | Path] = ["gh", "release", "download", f"v{VERSION}", "-R", REPOSITORY, "-D", directory]
    for name in PINS:
        command.extend(("-p", name))
    run(command)
    for name, digest in PINS.items():
        if sha256((directory / name).read_bytes()) != digest:
            raise ToolError(f"Workshop baseline asset digest mismatch: {name}")

    published = document((directory / "digests.json").read_text())
    references = {}
    for name in ("prism3d", "prism3d-projects"):
        repository = f"{REGISTRY}/{name}"
        reference = f"{repository}@{published[f'{repository}:{VERSION}']}"
        run(
            [
                "cosign",
                "verify",
                reference,
                "--certificate-identity",
                f"https://github.com/{REPOSITORY}/.github/workflows/publish.yml@refs/tags/v{VERSION}",
                "--certificate-oidc-issuer",
                "https://token.actions.githubusercontent.com",
            ],
            capture=True,
        )
        references[name] = reference

    # Keep the shipped Caddy policy with the shipped Compose file. The E2E
    # overlay omits SearXNG, so its configuration is not needed.
    with tarfile.open(directory / ARCHIVE, "r:gz") as bundle:
        for member in ("compose.yaml", "deploy/charts/prism3d/Caddyfile"):
            stream = bundle.extractfile(member)
            if stream is None:
                raise ToolError(f"Missing regular file in Workshop baseline: {member}")
            path = directory / member
            path.parent.mkdir(parents=True, exist_ok=True)
            with stream:
                path.write_bytes(stream.read())

    images = directory / "baseline-images.json"
    services = {service: {"image": references["prism3d"]} for service in ("prism3d", "workshop-schema")}
    images.write_text(json.dumps({"services": services}))
    print(f"Verified Workshop v{VERSION} Compose and signed OCI indexes", flush=True)
    return (str(directory / "compose.yaml"), str(ROOT / OVERLAY), str(images)), references["prism3d-projects"]
