# Build a local Orca editor proof image

This builds the current Projects service and web assets with the previously
qualified native Orca runtime and reviewed U1 profile files. It does not
change the default Projects image or publish anything. Run on a matching
native Linux Docker daemon (a Linux VM on Apple Silicon is fine).

The build needs the unpublished package commit
`f4576213b10d512f705cb8c31ad7e9f7a23e0da7`. If your checkout doesn't
contain it, obtain the exact object or a local Git bundle from the
qualification handoff. For a bundle advertising
`refs/keep/1161/package-f4576213`, import that ref:

```sh
git fetch /absolute/path/package.bundle \
  refs/keep/1161/package-f4576213:refs/keep/1161/package-f4576213
```

Run the following from the checkout to qualify. The frozen recipe owns the
vendor binary, Debian snapshot and runtime inventory. The current
profile stager owns the profile pins.

```sh
set -eu
frozen=f4576213b10d512f705cb8c31ad7e9f7a23e0da7
git cat-file -e "$frozen^{commit}"
test -z "$(git status --porcelain)"
revision=$(git rev-parse HEAD)
unset DOCKER_DEFAULT_PLATFORM
python3 -B -c 'import platform; from tools.ci.orca_proof import architecture; from tools.process import output; architecture(platform.machine(), output(["docker", "info", "--format", "{{.Architecture}}"]).strip())'
out=$(mktemp -d "${TMPDIR:-/tmp}/orca-1161.XXXXXXXX")
trap 'rm -rf "$out"' EXIT
images="prism3d-e2e-images-$(basename "$out" | tr '[:upper:].' '[:lower:]-')"
git archive "$frozen" docker/projects-orca docs/development/orca-projects-package.md | tar -x -C "$out"
python3 -B -c 'from pathlib import Path; import sys; from tools.ci.orca_u1_inputs import stage; stage(Path(sys.argv[1]))' "$out/profiles"
cat > "$out/candidate.Dockerfile" <<'EOF'
# syntax=docker/dockerfile:1@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183
FROM qualified-package AS candidate
COPY --chmod=a+rX --from=stock-profiles / /opt/prism3d/orca/resources/profiles/
EOF
cat > "$out/candidate.hcl" <<EOF
target "projects-orca-candidate" {
  context = "."
  dockerfile = "$out/candidate.Dockerfile"
  target = "candidate"
  contexts = {
    qualified-package = "target:projects-orca"
    stock-profiles = "$out/profiles"
  }
  labels = {
    "org.opencontainers.image.revision" = "$revision"
    "io.prism3d.orca.package.revision" = "$frozen"
    "io.prism3d.orca.purpose" = "1161-local-packaged-editor-proof"
  }
  tags = ["$images-projects"]
}
EOF
docker buildx bake -f "$out/docker/projects-orca/bake.hcl" -f "$out/candidate.hcl" \
  --allow "fs.read=$out" --load \
  --set "projects-orca.context=$out" projects-orca-candidate
docker compose --env-file /dev/null -p "$images" -f compose.yaml -f e2e/compose.yaml \
  build prism3d workshop-schema mocks
PROJECTS_E2E_SESSION_KEY=build-only \
  docker compose --env-file /dev/null -p "$images" -f e2e/projects-standalone.yaml build identity-host
docker image inspect "$images-projects" --format '{{json .RepoTags}} {{.Id}} {{.Os}}/{{.Architecture}}'
```

Run the [packaged editor check](orca-u1-qualification.md#packaged-editor-check)
with that `images` value. The recipe reproduces the pinned Orca inputs
and the native installation layout, not necessarily the OCI image ID.
After both runs, remove only the tags you built:

```sh
docker image rm "$images-projects" "$images-identity-host" "$images-prism3d" \
  "$images-workshop-schema" "$images-mocks"
```
