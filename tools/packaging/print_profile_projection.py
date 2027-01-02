"""Verify the SQLite v1 content against the canonical review before sharing profiles across setups."""

import hashlib
import json
import re
import sqlite3
from typing import TypedDict

from tools.process import ToolError

FIELDS = {"machine": 10, "filament": 20, "process": 61}


class Origin(TypedDict):
    path: str
    sha256: str


class Source(TypedDict):
    repository: str
    commit: str
    rights: dict[str, str]


class Distribution(Source):
    distribution: str


class Hardware(Source):
    printers: dict[str, object]


class Filament(Source):
    materials: dict[str, str]


class References(TypedDict):
    hardware: Hardware
    filament: Filament


class Manifest(TypedDict):
    catalog: str
    schema: str
    id: str
    version: str
    redistribution: str
    review_manifest_sha256: str
    review_sha256: str
    setups: int
    files: dict[str, str]
    database_sha256: str
    source: Distribution
    references: References
    declaration: Origin


class Profile(TypedDict):
    id: str
    sha256: str
    revision: str
    scope: str
    chain: list[Origin]
    includes: list[Origin]
    definitions: dict[str, dict[str, object]]
    settings: dict[str, dict[str, object]]


class Default(TypedDict):
    printerId: str
    nozzleMicrons: int
    materialId: str
    id: str
    sha256: str
    machineId: str
    filamentId: str
    processId: str
    modelSource: Origin


def sha256(raw: bytes) -> str:
    return hashlib.sha256(raw).hexdigest()


def canonical(value: object) -> bytes:
    return (json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False) + "\n").encode()


def verified(payload: dict[str, object], expected: str) -> dict[str, object]:
    if sha256(canonical(payload)) != expected:
        raise ToolError(f"Content digest mismatch for {payload['id']}")
    return {**payload, "sha256": expected}


def check_database(db: sqlite3.Connection) -> None:
    if db.execute("PRAGMA user_version").fetchone() != (1,):
        raise ToolError("Expected print profile SQLite schema v1")
    if (
        db.execute("PRAGMA integrity_check").fetchall() != [("ok",)]
        or db.execute("PRAGMA foreign_key_check").fetchall()
    ):
        raise ToolError("Print profile SQLite integrity or foreign key check failed")
    tables = {
        name: tuple(row[1] for row in db.execute("SELECT * FROM pragma_table_xinfo(?)", (name,)))
        for (name,) in db.execute("SELECT name FROM sqlite_schema WHERE type IN ('table', 'view')")
    }
    if tables != {
        "profiles": ("id", "scope", "revision", "sha256", "chain", "includes"),
        "settings": ("profile_id", "field", "definition", "setting"),
        "defaults": (
            "printer_id",
            "nozzle_microns",
            "material_id",
            "id",
            "sha256",
            "model_source",
            "machine_id",
            "filament_id",
            "process_id",
        ),
    }:
        raise ToolError("Unexpected print profile tables or columns")


def check_origin(origin: Origin, scope: str, paths: dict[str, str]) -> None:
    path, digest = origin["path"], origin["sha256"]
    if (
        set(origin) != {"path", "sha256"}
        or not path.startswith(f"resources/profiles/BBL/{scope}/")
        or not path.endswith(".json")
        or any(part in ("", ".", "..") for part in path.split("/"))
        or not re.fullmatch("[0-9a-f]{64}", digest)
        or paths.setdefault(path, digest) != digest
    ):
        raise ToolError(f"Invalid or conflicting source: {path}")


def check_setting_parent(field: str, source: dict[str, object], profile: Profile) -> None:
    index = source.get("chain_index")
    if set(source) != {"key", "chain_index"} or type(index) is not int or not 0 <= index < len(profile["chain"]):
        raise ToolError(f"Invalid parent for {field}")


def check_setting(field: str, profile: Profile, declaration: Origin) -> None:
    definition, setting = profile["definitions"][field], profile["settings"][field]
    if definition["type"] not in ("number", "boolean", "choice", "relative") or setting["mode"] not in (
        "explicit",
        "automatic",
        "unsupported",
        "relative",
        "indexed",
    ):
        raise ToolError(f"Unknown print setting: {field}")
    source = setting["source"]
    if not isinstance(source, dict) or not isinstance(source.get("key"), str) or not source["key"]:
        raise ToolError(f"Missing origin for {field}")
    if set(source) == {"key", "definition"} and source["definition"] == declaration:
        return
    check_setting_parent(field, source, profile)


def check_profile_origins(profile: Profile, paths: dict[str, str]) -> None:
    # Only an empty array can be omitted when reconstructing the signed-off review.
    if not isinstance(profile["chain"], list) or not profile["chain"] or not isinstance(profile["includes"], list):
        raise ToolError(f"Missing parent chain or malformed includes: {profile['id']}")
    seen: set[str] = set()
    for origin in (*profile["chain"], *profile["includes"]):
        check_origin(origin, profile["scope"], paths)
        if origin["path"] in seen:
            raise ToolError(f"Repeated parent or include: {profile['id']}")
        seen.add(origin["path"])


def read_profiles(db: sqlite3.Connection, manifest: Manifest, paths: dict[str, str]) -> dict[str, Profile]:
    profiles: dict[str, Profile] = {}
    for identity, scope, revision, digest, chain, includes in db.execute("SELECT * FROM profiles ORDER BY id"):
        if scope not in FIELDS or identity in profiles or revision != manifest["source"]["commit"]:
            raise ToolError(f"Unexpected profile identity or revision: {identity}")
        profile: Profile = {
            "id": identity,
            "scope": scope,
            "revision": revision,
            "sha256": digest,
            "chain": json.loads(chain),
            "includes": json.loads(includes),
            "definitions": {},
            "settings": {},
        }
        check_profile_origins(profile, paths)
        key = [manifest["source"]["distribution"], profile["chain"][-1]["path"]]
        if identity != f"{scope}-{sha256(canonical(key))}":
            raise ToolError(f"Incorrect profile ID: {identity}")
        profiles[identity] = profile
    for identity, field, definition, setting in db.execute("SELECT * FROM settings ORDER BY profile_id, field"):
        profile = profiles[identity]
        if field in profile["settings"]:
            raise ToolError(f"Duplicate field {field} in {identity}")
        profile["definitions"][field] = json.loads(definition)
        profile["settings"][field] = json.loads(setting)
        check_setting(field, profile, manifest["declaration"])
    return profiles


def review_profile(profile: Profile) -> dict[str, object]:
    if len(profile["settings"]) != FIELDS[profile["scope"]]:
        raise ToolError(f"Incomplete profile: {profile['id']}")
    # The review nests each profile under its scope and omits empty includes.
    payload = {key: value for key, value in profile.items() if key not in ("sha256", "scope", "includes")}
    if profile["includes"]:
        payload["includes"] = profile["includes"]
    return verified(payload, profile["sha256"])


def review_setup(
    setup: Default,
    references: References,
    profiles: dict[str, Profile],
    reviewed: dict[str, dict[str, object]],
) -> dict[str, object]:
    ids = {"machine": setup["machineId"], "filament": setup["filamentId"], "process": setup["processId"]}
    if setup["id"] != f"link-{sha256(canonical(ids))}":
        raise ToolError(f"Incorrect setup ID: {setup['id']}")
    if any(key not in profiles or profiles[key]["scope"] != scope for scope, key in ids.items()):
        raise ToolError(f"Missing or mismatched profile for {setup['id']}")
    if (
        setup["printerId"] not in references["hardware"]["printers"]
        or setup["materialId"] not in references["filament"]["materials"].values()
        or setup["nozzleMicrons"] not in (200, 400, 600, 800)
    ):
        raise ToolError(f"Unknown target for {setup['id']}")
    target = {
        "printer": setup["printerId"],
        "nozzle_microns": setup["nozzleMicrons"],
        "material": setup["materialId"],
        "hardware_revision": references["hardware"]["commit"],
        "filament_revision": references["filament"]["commit"],
    }
    return verified(
        {
            "id": setup["id"],
            "model": setup["modelSource"],
            "target": target,
            "profiles": {scope: reviewed[key] for scope, key in ids.items()},
        },
        setup["sha256"],
    )


def project(db: sqlite3.Connection, manifest: Manifest) -> tuple[list[Default], dict[str, Profile]]:
    check_database(db)
    paths: dict[str, str] = {}
    profiles = read_profiles(db, manifest, paths)
    reviewed = {key: review_profile(profile) for key, profile in profiles.items()}
    defaults: list[Default] = []
    setups = []
    used: set[str] = set()
    rows = db.execute("SELECT * FROM defaults ORDER BY printer_id, nozzle_microns, material_id")
    for printer, microns, material, identity, digest, model, machine, filament, process in rows:
        setup: Default = {
            "printerId": printer,
            "nozzleMicrons": microns,
            "materialId": material,
            "id": identity,
            "sha256": digest,
            "modelSource": json.loads(model),
            "machineId": machine,
            "filamentId": filament,
            "processId": process,
        }
        check_origin(setup["modelSource"], "machine", paths)
        setups.append(review_setup(setup, manifest["references"], profiles, reviewed))
        used.update((machine, filament, process))
        defaults.append(setup)
    if used != profiles.keys() or len(defaults) != manifest["setups"]:
        raise ToolError("Unexpected profile or setup count")
    verified(
        {
            "id": manifest["id"],
            "schema": "prism3d.print-profiles.review.v1",
            "source": manifest["source"],
            "profiles": setups,
        },
        manifest["review_sha256"],
    )
    return defaults, profiles
