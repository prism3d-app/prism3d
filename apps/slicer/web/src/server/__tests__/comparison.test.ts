import { expect, test } from "bun:test";
import type { SavedRevision } from "@prism3d/shared/library";
import type { RequestContext } from "@prism3d/shared/runtime";
import { hexDigest, previousVersionWarning, readEstimates, sliceDifferences, sliceHistory } from "../comparison";
import type { SliceSaveTarget } from "../save";

const digest = Array.from({ length: 32 }, (_, i) => i);
const output = [...digest].reverse();
const saved: SavedRevision = {
  projectId: "project",
  projectTitle: "Workshop",
  fileId: "file",
  fileName: "Clip.3mf",
  revision: 4,
  revisionId: "source",
};
const rough = {
  slicer: "orca_slicer" as const,
  profiles: { printer: "U1", process: "Draft", filaments: ["PLA"], overrides: { infill: "15%", travel_speed: "70" } },
};
const prior = {
  engine_version: "2.4+old",
  settings: rough,
  target: { model: "U1", maker: "other" as const, nozzle_microns: 400 },
  estimates: { print_seconds: 5521, filaments: [{ total_milligrams: 12_500 }] },
  output_sha256: digest,
};
const target: SliceSaveTarget = {
  id: "job",
  plate: "plate",
  editorPlate: "plate2",
  number: 2,
  server: "orca_slicer",
  version: "2.5+new",
  profile: {
    server: "orca_slicer",
    version: "2.5+new",
    preview: null,
    target: prior.target,
    settings: { ...rough, profiles: { ...rough.profiles, process: "Fine", overrides: { infill: "18%" } } },
  },
  inputChecksum: digest,
  result: { format: "gcode", checksum: output, size: 16, messages: [] },
};
const earlier = { revision_id: "earlier", file_name: "Clip.gcode", revision: 1, recipe: prior };
const context = (request: RequestContext["request"]): RequestContext => ({
  request,
  signal: new AbortController().signal,
  session: { epoch: 1, access: { profile: "maker", role: "admin", version: 1 } },
});

test("reads candidates only for the exact source, prepared plate, and output format", async () => {
  const resource = sliceHistory(saved, target);
  expect(resource).toBeDefined();
  const result = await resource?.read(
    context(async (path, init) => {
      expect(init?.redirect).toBe("error");
      expect(path).toBe(
        `library/project/revisions/source/server-slice-history?input_sha256=${hexDigest(digest)}&number=2&format=gcode`,
      );
      return Response.json({ previous: [earlier] });
    }),
  );
  expect(result).toEqual([earlier]);
  const { inputChecksum: _digest, ...withoutDigest } = target;
  expect(sliceHistory(saved, withoutDigest)).toBeUndefined();
});

test.each([
  { body: null },
  { body: { previous: "never" } },
  { body: { previous: Array(13).fill(earlier) } },
  { body: { previous: [{ ...earlier, revision_id: 2 }] } },
  { body: { previous: [{ ...earlier, recipe: { ...prior, output_sha256: [] } }] } },
  { body: { previous: [{ ...earlier, recipe: { ...prior, settings: { slicer: "other" } } }] } },
  { body: { previous: [{ ...earlier, recipe: { ...prior, target: { ...prior.target, maker: "other brand" } } }] } },
  { body: { previous: [{ ...earlier, recipe: { ...prior, estimates: { ...prior.estimates, filaments: [{}] } } }] } },
  { body: {}, status: 503 },
])("a refusal or undecodable answer never implies that history is empty", async ({ body, status }) => {
  const resource = sliceHistory(saved, target);
  if (!resource) throw new Error("Expected the comparison resource");
  const result = resource.read(context(async () => Response.json(body, { status: status ?? 200 })));
  await expect(result).rejects.toThrow();
});

test("lists native changes, unknown estimates and the exact version that cannot be reproduced", () => {
  const differences = sliceDifferences(prior, target);
  expect(differences).toContainEqual({ label: "Slicer", before: "OrcaSlicer 2.4", after: "OrcaSlicer 2.5" });
  expect(differences).toContainEqual({ label: "Engine build", before: "2.4+old", after: "2.5+new" });
  expect(differences).toContainEqual({ label: "infill", before: "15%", after: "18%" });
  expect(differences).toContainEqual({ label: "travel_speed", before: "70", after: "Default" });
  expect(differences).toContainEqual({ label: "Estimated time", before: "1 h 32 min 1 s", after: "Not reported" });
  expect(differences).toContainEqual({ label: "Filament 1", before: "12.5 g", after: "Not reported" });
  expect(differences).toContainEqual({ label: "SHA-256", before: hexDigest(digest), after: hexDigest(output) });
  expect(previousVersionWarning(prior, [target.profile])).toBeDefined();
  expect(previousVersionWarning(prior, [{ ...target.profile, version: prior.engine_version }])).toBeUndefined();
  expect(readEstimates(null)).toBeUndefined();
  expect(readEstimates({ print_seconds: null, filaments: [{ total_milligrams: null }] })).toEqual({
    print_seconds: null,
    filaments: [{ total_milligrams: null }],
  });
});
