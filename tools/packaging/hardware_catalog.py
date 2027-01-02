"""Fetch the pinned hardware catalog from GHCR and regenerate the shared offline JSON."""

import argparse
import gzip
import hashlib
import json
import math
import sqlite3
import zlib
from collections import defaultdict
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Literal, TypedDict

from tools.packaging.hardware_catalog_facts import Facts, Value, text
from tools.packaging.hardware_catalog_parts import factory_parts, project_parts
from tools.process import ROOT, ToolError, exit_status, run

REFERENCE = (
    "ghcr.io/prism3d-app/hardware-catalog:2027.1.1@"
    "sha256:c66a85ceca6f5308b2e4567b181c103b777f697cb138b628363237924cc5df37"
)
ARTIFACT_TYPE = "application/vnd.prism3d.hardware-catalog.v1"
OUTPUT = ROOT / "shared/web/src/hardware-catalog/data.json"
ARCHIVE = "catalog.sqlite.gz"
LAYER_TYPES = {"manifest.json": "application/json", ARCHIVE: "application/vnd.sqlite3+gzip"}

# Verbatim from the catalog source at the revision named by the release.
MIT_NOTICE = """MIT License

Copyright (c) 2026 Prism3D contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
"""


SurfaceFinish = Literal["smooth", "textured", "satin"]


class Option(TypedDict):
    id: str
    name: str


class Surface(Option):
    finish: SurfaceFinish | None


class Nozzle(Option):
    diameterMicrons: int
    material: str | None
    flow: str | None


Point = tuple[float, float]


class Volume(TypedDict):
    outlineMm: list[Point]
    keepOutsMm: list[list[Point]]
    heightMm: float


ToolChanger = Literal["toolhead", "nozzle"]


class Colorway(TypedDict):
    body: str
    accent: str


class Model(TypedDict):
    id: str
    name: str
    brand: Option
    localApi: list[str]
    motion: str | None
    enclosure: str | None
    sizes: int
    surfaces: list[Surface]
    nozzles: list[Nozzle]
    volume: Volume | None
    colorway: Colorway | None
    toolPositions: int | None
    toolChanger: ToolChanger | None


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


def fetch_artifact(path: Path, repository: str, digest: str) -> Artifact:
    run(["oras", "manifest", "fetch", "--output", path, f"{repository}@{digest}"], capture=True)
    raw = path.read_bytes()
    if f"sha256:{hashlib.sha256(raw).hexdigest()}" != digest:
        raise ToolError("OCI manifest does not match the pinned digest")
    oci: Artifact = json.loads(raw)
    if (
        oci.get("schemaVersion") != 2
        or oci.get("mediaType") != "application/vnd.oci.image.manifest.v1+json"
        or oci.get("artifactType") != ARTIFACT_TYPE
    ):
        raise ToolError(f"Expected an OCI {ARTIFACT_TYPE} manifest")
    return oci


def fetch_layer(path: Path, repository: str, artifact: Artifact) -> bytes:
    name = path.name
    media_type = LAYER_TYPES[name]
    layers = [
        layer
        for layer in artifact["layers"]
        if layer.get("annotations", {}).get("org.opencontainers.image.title") == name
    ]
    if len(layers) != 1 or layers[0]["mediaType"] != media_type:
        raise ToolError(f"Expected one OCI {name} layer of type {media_type}")
    layer = layers[0]
    run(["oras", "blob", "fetch", "--output", path, f"{repository}@{layer['digest']}"], capture=True)
    data = path.read_bytes()
    if layer["digest"] != f"sha256:{hashlib.sha256(data).hexdigest()}" or layer["size"] != len(data):
        raise ToolError(f"{name} does not match its OCI layer descriptor")
    return data


def release_credits(
    metadata: bytes, compressed: bytes, oci: Artifact, reference: str, version: str
) -> dict[str, object]:
    manifest = json.loads(metadata)
    if manifest["catalog"] != "hardware" or manifest["version"] != version:
        raise ToolError(f"Expected a hardware release manifest for {version}")
    if manifest["files"][ARCHIVE] != hashlib.sha256(compressed).hexdigest():
        raise ToolError(f"{ARCHIVE} does not match the release manifest")
    if manifest["license"] != "MIT" or manifest["revision"] != oci["annotations"]["org.opencontainers.image.revision"]:
        raise ToolError("The hardware release license or source revision does not match its projection contract")
    return {
        "reference": reference,
        "revision": manifest["revision"],
        "source": oci["annotations"]["org.opencontainers.image.source"],
        "license": manifest["license"],
        "licenseText": MIT_NOTICE,
        "attribution": manifest["attribution"],
        "sources": manifest["sources"],
    }


def download(work: Path, reference: str) -> tuple[Path, dict[str, object]]:
    tagged, digest = reference.split("@")
    repository, version = tagged.rsplit(":", 1)
    artifact = fetch_artifact(work / "oci.json", repository, digest)
    metadata = fetch_layer(work / "manifest.json", repository, artifact)
    compressed = fetch_layer(work / ARCHIVE, repository, artifact)
    credits = release_credits(metadata, compressed, artifact, reference, version)
    database = work / "catalog.sqlite"
    database.write_bytes(gzip.decompress(compressed))
    return database, {"version": version, "credits": credits}


def surface_finishes(database: sqlite3.Connection) -> dict[str, SurfaceFinish]:
    finishes: dict[str, SurfaceFinish] = {}
    for term_id, term in database.execute("SELECT id, term FROM hardware_terms WHERE vocabulary = 'surfaces'"):
        finish: object = json.loads(term).get("finish")
        if finish == "smooth" or finish == "textured" or finish == "satin":
            finishes[term_id] = finish
    return finishes


def surface_finish(facts: Facts, finishes: dict[str, SurfaceFinish]) -> SurfaceFinish | None:
    side_a = finishes.get(text(facts, "sides.a.surface") or "")
    # A one-sided plate has only A. If B is documented at all, the product
    # needs agreement between both sides, even if B has only a label or guidance.
    if any(field.startswith("sides.b.") for field in facts):
        side_b = finishes.get(text(facts, "sides.b.surface") or "")
        if side_b != side_a:
            return None
    return side_a


def polygon(facts: Facts, field: str) -> list[Point] | None:
    xs, ys = facts.get(f"{field}.x", {}), facts.get(f"{field}.y", {})
    if len(xs) < 3 or xs.keys() != ys.keys():
        return None
    points = []
    for item in sorted(xs):
        x, y = xs[item].mm(), ys[item].mm()
        if x is None or y is None:
            return None
        points.append((x, y))
    return points


def volume(facts: Facts) -> Volume | None:
    outline = polygon(facts, "volume.outline.polygon")
    height = facts.get("volume.height", {}).get(0)
    height_mm = height.mm() if height else None
    if outline is None or height_mm is None or height_mm <= 0:
        return None

    keep_outs = []
    fields = {field.rsplit(".", 1)[0] for field in facts if field.startswith("volume.keep_outs.")}
    for field in sorted(fields, key=lambda field: int(field.rsplit(".", 1)[1])):
        keep_out = polygon(facts, field)
        if keep_out is None:
            return None
        keep_outs.append(keep_out)
    return {"outlineMm": outline, "keepOutsMm": keep_outs, "heightMm": height_mm}


def colorway(facts: Facts) -> Colorway | None:
    """The first colourway, by id, that states both colours."""
    for field in sorted(facts):
        parts = field.split(".")
        if len(parts) == 3 and parts[0] == "colorways" and parts[2] == "body":
            body, accent = text(facts, field), text(facts, f"colorways.{parts[1]}.accent")
            if body and accent:
                return {"body": body, "accent": accent}
    return None


def tool_positions(facts: Facts) -> int | None:
    value = facts.get("tools.positions", {}).get(0)
    count = value.point() if value else None
    return int(count) if count and count > 0 and count.is_integer() else None


def tool_changer(facts: Facts) -> ToolChanger | None:
    changer = text(facts, "tools.changer")
    known: tuple[ToolChanger, ...] = ("toolhead", "nozzle")
    return next((kind for kind in known if kind == changer), None)


def local_api(facts: Facts) -> list[str]:
    """How software on the local network reaches the printer as it ships."""
    return [value.text for _, value in sorted(facts.get("local_api", {}).items()) if value.text]


def brand_names(database: sqlite3.Connection) -> dict[str, str]:
    rows = database.execute("SELECT id, term FROM hardware_terms WHERE vocabulary = 'brands'")
    return {term_id: json.loads(term)["name"] for term_id, term in rows}


def nozzle_options(part_id: str, name: str, facts: Facts) -> list[Nozzle]:
    options: dict[str, Nozzle] = {}
    for item, value in facts.get("variants.diameter", {}).items():
        mm = value.mm()
        if mm is None or mm <= 0:
            continue
        microns = round(mm * 1000)
        if microns <= 0 or not math.isclose(mm * 1000, microns, rel_tol=0, abs_tol=1e-7):
            continue
        material, flow = text(facts, "variants.material", item), text(facts, "variants.flow", item)
        # The publisher's nozzle variant item is a list position, not a persistent ID.
        option_id = f"{part_id}:{microns}:{material or '-'}:{flow or '-'}"
        options[option_id] = {
            "id": option_id,
            "name": name,
            "diameterMicrons": microns,
            "material": material,
            "flow": flow,
        }
    return list(options.values())


def catalog_facts(database: sqlite3.Connection) -> tuple[dict[tuple[str, str], Facts], dict[str, set[str]]]:
    facts: dict[tuple[str, str], Facts] = defaultdict(dict)
    variant_volumes: dict[str, set[str]] = defaultdict(set)
    for hardware_id, variant, field, item, *value in database.execute(
        """SELECT hardware_id, variant, field, item, number, number_max, unit, text, conditions
           FROM hardware_values
           WHERE field GLOB 'volume.*'
              OR field GLOB 'sides.[ab].*'
              OR field GLOB 'colorways.*'
              OR field GLOB 'local_api*'
              OR field IN ('name', 'tools.positions', 'tools.changer', 'motion', 'capabilities.enclosure.availability')
              OR field IN ('variants.diameter', 'variants.material', 'variants.flow')"""
    ):
        facts[hardware_id, variant].setdefault(field, {})[item] = Value(*value)
        if variant and field.startswith("volume."):
            variant_volumes[hardware_id].add(variant)
    return facts, variant_volumes


def add_parts(database: sqlite3.Connection, models: dict[str, Model], facts: dict[tuple[str, str], Facts]) -> None:
    finishes = surface_finishes(database)
    # A model-only picker cannot represent a caveat or a restriction to printer
    # variants/tool positions. Never widen such a fit or infer a new fit from names.
    for part, variant, printer, kind, name in database.execute(
        """SELECT fit.hardware_id, fit.variant, fit.printer_id, part.kind, part.name
           FROM hardware_fit fit
           JOIN hardware part ON part.id = fit.hardware_id AND part.kind IN ('plate', 'nozzle')
           JOIN hardware printer ON printer.id = fit.printer_id AND printer.kind = 'printer'
           WHERE fit.level = 'drop-in' AND fit.condition IS NULL
             AND NOT EXISTS (
                 SELECT 1 FROM hardware_values scope
                 WHERE scope.hardware_id = fit.hardware_id AND scope.variant = fit.variant
                   AND scope.field IN (
                       'fit.' || fit.printer_id || '.variants', 'fit.' || fit.printer_id || '.positions'
                   )
             )"""
    ):
        part_id = f"{part}:{variant}" if variant else part
        values = facts.get((part, variant), {})
        if kind == "plate":
            label = text(values, "name")
            # The producer shares plate sides across sizes. An explicit variant
            # field takes precedence even if it cannot resolve to a known finish.
            appearance = facts.get((part, ""), {}) | values if variant else values
            models[printer]["surfaces"].append(
                {
                    "id": part_id,
                    "name": f"{name} ({label})" if label else name,
                    "finish": surface_finish(appearance, finishes),
                }
            )
        else:
            models[printer]["nozzles"].extend(nozzle_options(part_id, name, values))


def project(database: sqlite3.Connection) -> list[Model]:
    if database.execute("PRAGMA quick_check").fetchall() != [("ok",)]:
        raise ToolError("Hardware catalog SQLite integrity check failed")
    facts, variant_volumes = catalog_facts(database)
    brands = brand_names(database)
    models: dict[str, Model] = {
        model_id: {
            "id": model_id,
            "name": name,
            "brand": {"id": brand_id, "name": brands[brand_id]},
            "localApi": local_api(facts.get((model_id, ""), {})),
            "motion": text(facts.get((model_id, ""), {}), "motion"),
            "enclosure": text(facts.get((model_id, ""), {}), "capabilities.enclosure.availability"),
            "sizes": len(variant_volumes.get(model_id, ())),
            "surfaces": [],
            "nozzles": [],
            "volume": None if model_id in variant_volumes else volume(facts.get((model_id, ""), {})),
            "colorway": colorway(facts.get((model_id, ""), {})),
            "toolPositions": tool_positions(facts.get((model_id, ""), {})),
            "toolChanger": tool_changer(facts.get((model_id, ""), {})),
        }
        for model_id, brand_id, name in database.execute(
            "SELECT id, brand_id, name FROM hardware WHERE kind = 'printer' ORDER BY id"
        )
    }
    add_parts(database, models, facts)
    for model in models.values():
        model["surfaces"].sort(key=lambda surface: surface["id"])
        model["nozzles"].sort(key=lambda nozzle: nozzle["id"])
    return list(models.values())


def regenerate() -> None:
    with TemporaryDirectory() as temporary:
        try:
            path, release = download(Path(temporary), REFERENCE)
            with closing(sqlite3.connect(f"{path.as_uri()}?mode=ro", uri=True)) as database:
                projection = {
                    **release,
                    "models": project(database),
                    "parts": project_parts(database),
                    "factoryParts": factory_parts(database),
                }
            OUTPUT.write_bytes((json.dumps(projection, ensure_ascii=False, indent=2, allow_nan=False) + "\n").encode())
        except (OSError, ValueError, KeyError, TypeError, EOFError, sqlite3.Error, zlib.error) as failure:
            raise ToolError(f"Hardware catalog projection: {failure}") from failure


def main(argv: list[str] | None = None) -> int:
    argparse.ArgumentParser(description=__doc__).parse_args(argv)
    return exit_status(regenerate)


if __name__ == "__main__":
    raise SystemExit(main())
