"""Fetch the pinned print profile release from GHCR and regenerate Slicer's offline defaults."""

import argparse
import gzip
import io
import json
import re
import sqlite3
import zlib
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import TypedDict

from tools.packaging.print_profile_projection import Default, Manifest, Profile, project, sha256
from tools.process import ROOT, ToolError, exit_status, run

# https://github.com/prism3d-app/prism3d/issues/2111#issuecomment-8309163494
REFERENCE = (
    "ghcr.io/prism3d-app/print-profile-catalog:2027.1.0@"
    "sha256:ea7f9ddd2bf02a31f1016f63828f838b4da45108887e16db85877c9afa2ce678"
)
REVISION = "f22921d32553f78b4c8ca06838de6be747b29521"
MANIFEST_SHA256 = "975c9cc6b4db964b5d509c19f509aa87b589ec9eaecb3e662af211a155daf448"
ARCHIVE_SHA256 = "81c026cbce2541857578416f15d34c510689cd909d30a48d864d242973da868b"
DATABASE_SHA256 = "2363fce2c61e1b67de4341034e12197b445cb14844536712c1bf440446e54854"
REVIEW_MANIFEST = "a7f67c12dff379dd38632b92ed575f3f3d0a0c88934c55d52561004d06a7bc93"
ARTIFACT_TYPE = "application/vnd.prism3d.print-profiles.v1"
OUTPUT = ROOT / "apps/slicer/web/src/profiles/defaults.json"
ACCEPTED = OUTPUT.with_name("accepted.json")
ARCHIVE = "catalog.sqlite.gz"
NOTICES = {
    "NOTICE.md": "text/markdown",
    "LICENSE": "text/plain",
    "BambuStudio-LICENSE": "text/plain",
    "hardware-LICENSE": "text/plain",
    "filament-LICENSE": "text/plain",
}
LAYER_TYPES = {"manifest.json": "application/json", ARCHIVE: "application/vnd.sqlite3+gzip", **NOTICES}


class Layer(TypedDict):
    mediaType: str
    digest: str
    size: int
    annotations: dict[str, str]


class Artifact(TypedDict):
    schemaVersion: int
    mediaType: str
    artifactType: str
    layers: list[Layer]
    annotations: dict[str, str]


def check_artifact(oci: Artifact, version: str) -> None:
    annotations = oci["annotations"]
    if (
        oci["schemaVersion"] != 2
        or oci["mediaType"] != "application/vnd.oci.image.manifest.v1+json"
        or oci["artifactType"] != ARTIFACT_TYPE
        or annotations["org.opencontainers.image.version"] != version
        or annotations["org.opencontainers.image.revision"] != REVISION
        or annotations["org.opencontainers.image.source"]
        != "https://github.com/prism3d-app/prism3d-print-profile-catalog"
    ):
        raise ToolError(f"Expected the reviewed {ARTIFACT_TYPE} release {version}")


def add_layer(layers: dict[str, Layer], layer: Layer) -> None:
    name = layer["annotations"]["org.opencontainers.image.title"]
    if (
        name in layers
        or name not in LAYER_TYPES
        or layer["mediaType"] != LAYER_TYPES[name]
        or not re.fullmatch("sha256:[0-9a-f]{64}", layer["digest"])
        or type(layer["size"]) is not int
        or layer["size"] <= 0
    ):
        raise ToolError(f"Unexpected or duplicate OCI layer: {name}")
    layers[name] = layer


def descriptors(raw: bytes, digest: str, version: str) -> dict[str, Layer]:
    if f"sha256:{sha256(raw)}" != digest:
        raise ToolError("OCI manifest does not match the pinned digest")
    oci: Artifact = json.loads(raw)
    check_artifact(oci, version)
    layers: dict[str, Layer] = {}
    for layer in oci["layers"]:
        add_layer(layers, layer)
    if layers.keys() != LAYER_TYPES.keys():
        raise ToolError("Missing print profile release layers")
    return layers


def download(work: Path, repository: str, digest: str, version: str) -> dict[str, bytes]:
    path = work / "oci.json"
    target = f"{repository}@{digest}"
    run(["oras", "manifest", "fetch", "--output", path, target], capture=True)
    layers = descriptors(path.read_bytes(), digest, version)
    files = {}
    for name, layer in layers.items():
        path = work / name
        run(["oras", "blob", "fetch", "--output", path, f"{repository}@{layer['digest']}"], capture=True)
        data = path.read_bytes()
        if f"sha256:{sha256(data)}" != layer["digest"] or len(data) != layer["size"]:
            raise ToolError(f"{name} does not match its OCI layer descriptor")
        files[name] = data
    return files


def check_rights(name: str, rights: dict[str, str], files: dict[str, str]) -> None:
    if (
        rights["redistribution"] != "approved"
        or not rights["reason"].strip()
        or not rights["credit"].strip()
        or rights["license_sha256"] != files[f"{name}-LICENSE"]
    ):
        raise ToolError(f"Unapproved {name} redistribution or license")


def check_sources(manifest: Manifest) -> None:
    references = manifest["references"]
    if set(references) != {"hardware", "filament"} or manifest["source"]["distribution"] != "bambu-studio":
        raise ToolError("Unexpected print profile sources")
    # The two reference revisions are the app's hardware and filament catalog-2027.1.1 inputs.
    for name, source, repo, revision in (
        ("BambuStudio", manifest["source"], "bambulab/BambuStudio", "37b8262fb69d520d4350a247476e72b22ea8a3bf"),
        (
            "hardware",
            references["hardware"],
            "prism3d-app/prism3d-hardware-catalog",
            "71cf692fe928fe30dc7120c0a0f911c1a927a24a",
        ),
        (
            "filament",
            references["filament"],
            "prism3d-app/prism3d-filament-catalog",
            "74ddbcac61d8e179c9944b861a3501a7e046cc8d",
        ),
    ):
        rights = source["rights"]
        if source["repository"] != repo or source["commit"] != revision:
            raise ToolError(f"Unexpected {name} source revision")
        check_rights(name, rights, manifest["files"])


def check_release_metadata(manifest: Manifest, version: str) -> None:
    if (
        manifest["catalog"] != "print-profiles"
        or manifest["schema"] != "prism3d.print-profiles.sqlite.v1"
        or manifest["version"] != version
        or manifest["id"] != "printer-defaults"
        or manifest["redistribution"] != "approved"
        or manifest["review_manifest_sha256"] != REVIEW_MANIFEST
        or manifest["setups"] != 167
    ):
        raise ToolError(f"Expected the approved generic print profile release {version}")


def release(files: dict[str, bytes], version: str) -> Manifest:
    raw = files["manifest.json"]
    if sha256(raw) != MANIFEST_SHA256:
        raise ToolError("Untrusted print profile release manifest")
    manifest: Manifest = json.loads(raw)
    check_release_metadata(manifest, version)
    if set(manifest["files"]) != {*NOTICES, ARCHIVE} or manifest["files"][ARCHIVE] != ARCHIVE_SHA256:
        raise ToolError("Unexpected print profile release files")
    for name, expected in manifest["files"].items():
        if sha256(files[name]) != expected:
            raise ToolError(f"{name} does not match the release manifest")
    check_sources(manifest)
    return manifest


def unpack(archive: bytes, expected: str) -> bytes:
    with gzip.GzipFile(fileobj=io.BytesIO(archive)) as compressed:
        data = compressed.read(64 * 1024 * 1024 + 1)
    if len(data) > 64 * 1024 * 1024 or sha256(data) != expected or expected != DATABASE_SHA256:
        raise ToolError("Unexpected print profile database size or digest")
    return data


def web_numbers(value: object) -> object:
    if isinstance(value, dict):
        return {key: web_numbers(item) for key, item in value.items()}
    if isinstance(value, list):
        return [web_numbers(item) for item in value]
    if isinstance(value, float) and value.is_integer():
        return int(value)
    return value


def compact(value: object) -> bytes:
    # Match JSON.stringify of the emitted objects: same key order, no whitespace or trailing newline.
    return json.dumps(web_numbers(value), ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode()


def snapshot_hashes(defaults: list[Default], profiles: dict[str, Profile]) -> list[str]:
    hashes = []
    for setup in defaults:
        entries = [profiles[setup[key]] for key in ("machineId", "filamentId", "processId")]
        hashes.append(sha256(compact([REFERENCE, MANIFEST_SHA256, setup, *entries])))
    return hashes


def publish(projection: bytes, hashes: list[str]) -> None:
    accepted: list[str] = json.loads(ACCEPTED.read_bytes())
    if (
        not isinstance(accepted, list)
        or not accepted
        or not all(re.fullmatch("[0-9a-f]{64}", item) for item in accepted)
        or len(set(accepted)) != len(accepted)
    ):
        raise ToolError("Invalid accepted print profile hashes")
    history = list(dict.fromkeys([*accepted, *hashes]))
    # Stage both files first. A crash between renames can only add verified hashes;
    # the previous projection still has all its original hashes.
    with TemporaryDirectory(dir=OUTPUT.parent) as staging:
        candidate = Path(staging) / OUTPUT.name
        candidate.write_bytes(projection)
        if history != accepted:
            index = Path(staging) / ACCEPTED.name
            index.write_bytes(compact(history) + b"\n")
            index.replace(ACCEPTED)
        candidate.replace(OUTPUT)


def regenerate() -> None:
    try:
        tagged, digest = REFERENCE.split("@")
        repository, version = tagged.rsplit(":", 1)
        with TemporaryDirectory() as temporary:
            work = Path(temporary)
            files = download(work, repository, digest, version)
            manifest = release(files, version)
            path = work / "catalog.sqlite"
            path.write_bytes(unpack(files[ARCHIVE], manifest["database_sha256"]))
            with closing(sqlite3.connect(f"{path.as_uri()}?mode=ro", uri=True)) as database:
                defaults, profiles = project(database, manifest)
            projection = {
                "version": version,
                "reference": REFERENCE,
                "manifestSha256": MANIFEST_SHA256,
                "defaults": defaults,
                "profiles": profiles,
                "manifest": manifest,
                "notices": {name: files[name].decode("utf-8") for name in NOTICES},
            }
            encoded = compact(projection) + b"\n"
            hashes = snapshot_hashes(defaults, profiles)
        publish(encoded, hashes)
    except (OSError, ValueError, KeyError, TypeError, AttributeError, EOFError, sqlite3.Error, zlib.error) as failure:
        raise ToolError(f"Print profile projection: {failure}") from failure


def main(argv: list[str] | None = None) -> int:
    argparse.ArgumentParser(description=__doc__).parse_args(argv)
    return exit_status(regenerate)


if __name__ == "__main__":
    raise SystemExit(main())
