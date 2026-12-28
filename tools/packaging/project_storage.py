"""Check Projects Storage mounts in rendered release packages, without starting services."""

import sys
from enum import Enum

from tools.packaging.checks import (
    CHARTS,
    Findings,
    Problem,
    at,
    by_kind,
    compose_config,
    environment,
    helm_template,
    index,
    mapping,
    require,
    sequence,
)
from tools.process import exit_status

DATA_DIR = "/var/lib/project-storage"
S3_DIR = "/run/project-storage-s3"
S3_INPUT = "/disposable/s3-slots"
S3_FILES = {"project_s3_key": "key", "project_s3_slots": "slots.json"}
VOLUME = "projects_storage"
CLAIM = "project-storage"
S3_VOLUME = "project-storage-s3"
CONNECTORS = "project-connectors"
CONNECTOR_FILES = {
    "PROJECT_MYMINIFACTORY_CLIENT_ID": "client-id",
    "PROJECT_MYMINIFACTORY_CLIENT_SECRET": "client-secret",
    "PROJECT_DISCOVER_KEY": "discover.key",
    "PROJECT_COMMUNITY_KEY": "community.key",
}
SETUP = "project-storage-directory"
PROJECT = "project-storage-check"
POD_GID = 10001
RETIRED_ENV = {
    "PROJECT_BUILTIN_S3_CREDENTIALS_DIR",
    "PROJECT_STORAGE_SETTINGS_KEY_FILE",
    "PROJECT_S3_ENDPOINT",
    "PROJECT_S3_REGION",
    "PROJECT_S3_BUCKET",
    "PROJECT_S3_ACCESS_KEY_ID",
    "PROJECT_S3_SECRET_ACCESS_KEY",
}


class Rule(Enum):
    SINGLE_OWNER = "exactly one Projects process must host Storage"
    BASE_NO_S3 = "Projects must not depend on an S3 runtime or ambient credentials"
    LOCAL_DISK = "the Storage catalog and Library must have private persistent local disk"
    S3_SECRET = "only opt-in Projects may mount a read-only S3 slot configuration"
    CONNECTOR_FILES = "Projects connector secrets belong in private files, not the environment"
    SCRATCH = "only Projects may mount private Slicer scratch with a matching size limit"


def check_compose(config: object, *, optional_s3: bool = False) -> list[Problem]:
    found = Findings()
    services = mapping(at(config, "services"))
    projects = services.get("projects")
    env = mapping(at(projects, "environment"))
    storage = _compose_storage(services)
    s3_mounts = _compose_s3_mounts(services)
    found.expect(
        Rule.SINGLE_OWNER,
        at(projects, "scale") == 1 and at(projects, "container_name") == f"{PROJECT}-projects-1",
    )
    found.expect(
        Rule.BASE_NO_S3,
        not {"rustfs", "project-storage-init"}.intersection(services)
        and not RETIRED_ENV.intersection(env)
        and not at(projects, "ports"),
    )
    found.expect(Rule.LOCAL_DISK, _compose_disk(config, env, storage))
    found.expect(Rule.CONNECTOR_FILES, not CONNECTOR_FILES.keys() & env.keys())
    found.expect(Rule.S3_SECRET, _compose_s3(config, env, s3_mounts, optional_s3=optional_s3))
    return found.problems


def _compose_storage(services: dict[str, object]) -> dict[str, object]:
    return {
        name: mount
        for name, service in services.items()
        for mount in sequence(at(service, "volumes"))
        if at(mount, "source") == VOLUME
    }


def _compose_s3_mounts(services: dict[str, object]) -> set[tuple[str, object, object]]:
    return {
        (name, at(secret, "source"), at(secret, "target"))
        for name, service in services.items()
        for secret in sequence(at(service, "secrets"))
        if at(secret, "source") in S3_FILES or str(at(secret, "target")).startswith(f"{S3_DIR}/")
    }


def _compose_disk(config: object, env: dict[str, object], storage: dict[str, object]) -> bool:
    return (
        set(storage) == {"projects"}
        and at(storage, "projects", "type") == "volume"
        and at(storage, "projects", "target") == DATA_DIR
        and not at(storage, "projects", "read_only")
        and at(config, "volumes", VOLUME, "name") == f"{PROJECT}_{VOLUME}"
        and not at(config, "volumes", VOLUME, "driver_opts")
        and env.get("PROJECT_STORAGE_DATA_DIR") == DATA_DIR
    )


def _compose_s3(
    config: object, env: dict[str, object], s3_mounts: set[tuple[str, object, object]], *, optional_s3: bool
) -> bool:
    if not optional_s3:
        return not s3_mounts and "PROJECT_STORAGE_S3_DIR" not in env
    return (
        s3_mounts == {("projects", name, f"{S3_DIR}/{filename}") for name, filename in S3_FILES.items()}
        and env.get("PROJECT_STORAGE_S3_DIR") == S3_DIR
        and all(at(config, "secrets", name, "file") == f"{S3_INPUT}/{filename}" for name, filename in S3_FILES.items())
    )


def check_helm(
    rendered: list[object], *, optional_s3: bool = False, connectors: bool = False, enabled: bool = True
) -> list[Problem]:
    found = Findings()
    spec = at(by_kind(rendered), "StatefulSet", "spec")
    pod = at(spec, "template", "spec")
    apps = index(at(pod, "containers"))
    init = index(at(pod, "initContainers"))
    containers = {**apps, **init}
    env = index(at(apps, "projects", "env"))
    found.expect(Rule.SINGLE_OWNER, at(spec, "replicas") == 1 and ("projects" in apps) == enabled)
    found.expect(Rule.BASE_NO_S3, not RETIRED_ENV.intersection(env))
    found.expect(Rule.LOCAL_DISK, _helm_local(spec, containers, env, enabled=enabled))
    found.expect(
        Rule.CONNECTOR_FILES,
        not CONNECTOR_FILES.keys() & env.keys() and _helm_connectors(pod, containers, enabled and connectors),
    )
    found.expect(Rule.S3_SECRET, _helm_s3(pod, containers, env, enabled=enabled and optional_s3))
    return found.problems


def _helm_connectors(pod: object, containers: dict[str, object], enabled: bool) -> bool:
    mounts = {
        name: mount
        for name, container in containers.items()
        if (mount := index(at(container, "volumeMounts")).get(CONNECTORS))
    }
    volume = index(at(pod, "volumes")).get(CONNECTORS)
    if not enabled:
        return not mounts and not volume
    return (
        mounts == {"projects": {"name": CONNECTORS, "mountPath": "/run/project-connectors", "readOnly": True}}
        and at(volume, "secret", "secretName") == "connectors"
        and {at(item, "key"): at(item, "path") for item in sequence(at(volume, "secret", "items"))} == CONNECTOR_FILES
    )


def _helm_local(spec: object, containers: dict[str, object], env: dict[str, object], *, enabled: bool) -> bool:
    claim = sequence(at(spec, "volumeClaimTemplates"))
    setups = {
        name: at(container, "volumeMounts")
        for name, container in containers.items()
        if CLAIM in index(at(container, "volumeMounts"))
    }
    if not enabled:
        return not claim and not setups and SETUP not in containers
    return (
        _helm_disk(claim, setups)
        and at(containers, SETUP, "command")
        == ["install", "-d", "-m", "0700", "/storage/private", "/storage/private/library", "/storage/private/slices"]
        and at(spec, "template", "spec", "securityContext", "fsGroup") == POD_GID
        and at(env, "PROJECT_STORAGE_DATA_DIR", "value") == DATA_DIR
    )


def _helm_s3(pod: object, containers: dict[str, object], env: dict[str, object], *, enabled: bool) -> bool:
    sources = index(at(pod, "volumes"))
    s3_owners = {name for name, c in containers.items() if S3_VOLUME in index(at(c, "volumeMounts"))}
    if not enabled:
        return not s3_owners and S3_VOLUME not in sources and "PROJECT_STORAGE_S3_DIR" not in env
    return s3_owners == {"projects"} and _helm_s3_mount(containers, sources, env)


def _helm_s3_mount(containers: dict[str, object], sources: dict[str, object], env: dict[str, object]) -> bool:
    return (
        at(index(at(containers, "projects", "volumeMounts")), S3_VOLUME)
        == {"name": S3_VOLUME, "mountPath": S3_DIR, "readOnly": True}
        and at(sources, S3_VOLUME, "secret", "secretName") == "s3"
        and at(sources, S3_VOLUME, "secret", "items")
        == [{"key": "key", "path": "key"}, {"key": "slots.json", "path": "slots.json"}]
        and at(env, "PROJECT_STORAGE_S3_DIR", "value") == S3_DIR
    )


def _helm_disk(claim: list[object], setups: dict[str, object]) -> bool:
    return (
        len(claim) == 1
        and at(claim, 0, "metadata", "name") == CLAIM
        and at(claim, 0, "spec", "accessModes") == ["ReadWriteOnce"]
        and at(claim, 0, "spec", "resources", "requests", "storage") == "10Gi"
        and set(setups) == {"projects", SETUP}
        and index(setups["projects"]).get(CLAIM) == {"name": CLAIM, "mountPath": DATA_DIR, "subPath": "private"}
        and setups[SETUP] == [{"name": CLAIM, "mountPath": "/storage"}]
    )


def check() -> None:
    env = environment({"PROJECTS_E2E_SESSION_KEY": "fixture", "PROJECT_STORAGE_S3_DIR": S3_INPUT})
    base = ["-p", PROJECT]
    for file in ("compose.yaml", "e2e/projects-standalone.yaml"):
        args = [*base, "-f", file]
        require(f"{file} local Storage", check_compose(compose_config(args, env)))
        for mib in (1024, 512):
            override = {"SLICER_SCRATCH_MIB": str(mib)} if mib != 1024 else {}
            require(f"{file} Slicer scratch", compose_scratch(compose_config(args, env | override), mib))
        with_s3 = [*args, "-f", "deploy/compose/project-s3.yaml"]
        require(f"{file} opt-in S3", check_compose(compose_config(with_s3, env), optional_s3=True))

    chart = CHARTS / "prism3d"
    values = (
        "image=prism3d:test,projects.image=projects:test,publicUrl=https://workshop.example.org,"
        "existingSecret=host,settingsKeySecret=settings"
    )
    require("Helm local Storage", check_helm(helm_template(PROJECT, chart, values)))
    require("Helm Slicer scratch", helm_scratch(helm_template(PROJECT, chart, values), 1024))
    custom = helm_template(PROJECT, chart, f"{values},projects.slicerScratchMiB=512")
    require("Helm Slicer scratch override", helm_scratch(custom, 512))
    with_s3_values = f"{values},projects.storageS3Secret=s3"
    require("Helm opt-in S3", check_helm(helm_template(PROJECT, chart, with_s3_values), optional_s3=True))
    with_connectors = f"{values},projects.connectorsSecret=connectors"
    require("Helm connector files", check_helm(helm_template(PROJECT, chart, with_connectors), connectors=True))
    disabled = f"{with_s3_values},projects.connectorsSecret=connectors,projects.enabled=false,workflow=false"
    require("Helm without Projects", check_helm(helm_template(PROJECT, chart, disabled), enabled=False))
    require("Helm without Slicer scratch", helm_scratch(helm_template(PROJECT, chart, disabled), None))


def compose_scratch(config: object, mib: int) -> list[Problem]:
    projects = at(config, "services", "projects")
    mounts = [
        (name, mount)
        for name, service in mapping(at(config, "services")).items()
        for mount in sequence(at(service, "tmpfs"))
        if str(mount).startswith("/run/slicer:")
    ]
    expected = f"/run/slicer:size={mib}m,uid=10001,gid=10001,mode=0700,noexec,nosuid,nodev"
    found = Findings()
    found.expect(
        Rule.SCRATCH,
        mounts == [("projects", expected)]
        and at(projects, "environment", "SLICER_SCRATCH_MIB") == str(mib)
        and not at(projects, "mem_reservation")
        and int(str(at(projects, "mem_limit") or 0)) == 6 * 1024**3,
    )
    return found.problems


def helm_scratch(rendered: list[object], mib: int | None) -> list[Problem]:
    pod = at(by_kind(rendered), "StatefulSet", "spec", "template", "spec")
    apps = index(at(pod, "containers"))
    resources = at(apps, "projects", "resources")
    env = index(at(apps, "projects", "env"))
    volume = at(index(at(pod, "volumes")), "slicer-scratch")
    containers = apps | index(at(pod, "initContainers"))
    mounts = {
        name: mount
        for name, container in containers.items()
        if (mount := index(at(container, "volumeMounts")).get("slicer-scratch"))
    }
    found = Findings()
    found.expect(
        Rule.SCRATCH,
        (not mounts and volume is None)
        if mib is None
        else (
            mounts == {"projects": {"name": "slicer-scratch", "mountPath": "/run/slicer"}}
            and at(volume, "emptyDir") == {"medium": "Memory", "sizeLimit": f"{mib}Mi"}
            and at(env, "SLICER_SCRATCH_MIB", "value") == str(mib)
            and at(resources, "requests", "memory") == "0"
            and at(resources, "limits", "memory") == "6Gi"
        ),
    )
    return found.problems


if __name__ == "__main__":
    sys.exit(exit_status(check))
