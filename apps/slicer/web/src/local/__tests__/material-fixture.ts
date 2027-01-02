import { writeArchive } from "@prism3d/shared/archive";
import type { BrowserSliceGrant } from "@prism3d/shared/runtime";
import type { EngineDescription, ProfileCatalog } from "@prism3d/slicer-sdk/protocol";
import { setup } from "../../settings/__tests__/profile-fixture";
import { localJobsFor } from "../jobs";
import { describeLocal } from "../plate";
import { catalog, description } from "./metadata";

// Repeat one build resource, not two independent meshes. The first wall is
// unpainted, the next two explicitly use filament 1 and filament 2.
export function pyramids(importedExtruder?: 1 | 2) {
  const files = {
    "[Content_Types].xml": `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/>
      <Default Extension="config" ContentType="text/xml"/></Types>`,
    "_rels/.rels": `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="model" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel" Target="/3D/pair.model"/>
    </Relationships>`,
    "3D/pair.model": `<model xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" unit="millimeter">
      <resources><object id="7" type="model"><mesh><vertices>
        <vertex x="0" y="0" z="0"/><vertex x="8" y="0" z="0"/>
        <vertex x="0" y="6" z="0"/><vertex x="2" y="2" z="5"/>
      </vertices><triangles>
        <triangle v1="0" v2="1" v3="3"/>
        <triangle v1="1" v2="2" v3="3" paint_color="4"/>
        <triangle v1="2" v2="0" v3="3" paint_color="8"/>
        <triangle v1="0" v2="2" v3="1"/>
      </triangles></mesh></object></resources>
      <build>
        <item objectid="7" transform="1 0 0 0 1 0 0 0 1 10 12 0"/>
        <item objectid="7" transform="1 0 0 0 1 0 0 0 1 40 32 0"/>
      </build></model>`,
    ...(importedExtruder && {
      "Metadata/model_settings.config": `<config><object id="7">
        <metadata key="extruder" value="${importedExtruder}"/></object></config>`,
    }),
  };
  return writeArchive(new Map(Object.entries(files).map(([path, text]) => [path, new TextEncoder().encode(text)])));
}

const second = { id: "PETG", sha256: "2".repeat(64) };
const { profiles, build } = description.selection;
const engine: EngineDescription = {
  ...description,
  selection: {
    ...description.selection,
    build: { ...build, packageId: "fixture.material-paths" },
    profiles: { ...profiles, filaments: [...profiles.filaments, second] },
    format: "gcode",
  },
  features: ["multiMaterial", "paint"],
  tools: 2,
  maxInputBytes: 4 * 36,
  maxOutputBytes: 1024,
};
const presets: ProfileCatalog = {
  ...catalog,
  presets: [...catalog.presets, { scope: "filament", ...second, values: {} }],
};

export async function materialHost(file: Blob) {
  const { model, choices, grants, picker, multi } = await setup(file);
  const entry = await describeLocal(engine);
  if (entry.status !== "ready") throw new Error(entry.reason);
  const { selection } = entry;
  const distribution = picker.distributions.get(selection.distributionId);
  const qualified = distribution?.builds.find(({ key }) => key === multi.selection.key);
  if (!distribution || !qualified) throw new Error("Missing qualified fixture");
  const pin = { ...qualified, key: selection.key, slots: selection.slots };
  const listed = { ...distribution, builds: [...distribution.builds, pin] };
  picker.distributions.set(selection.distributionId, listed);
  const grant: BrowserSliceGrant = {
    engine,
    lifetime: multi.lifetime,
    timeoutMs: multi.timeoutMs,
    source: () => ({
      profiles: async () => presets,
      worker: async () => new Worker(new URL("./material.worker.ts", import.meta.url), { type: "module" }),
    }),
  };
  grants.set(selection.key, grant);
  const [left, right] = (await model.items("plate1", 0)) ?? [];
  if (!left?.ref || !right?.ref) throw new Error("Missing occurrences");
  const jobs = localJobsFor(model);
  const start = () => jobs.start("plate1", choices);
  return {
    model,
    choices,
    grant,
    selection,
    native: engine.selection,
    left: left.ref,
    right: right.ref,
    withdrawBuild: () => picker.distributions.set(selection.distributionId, distribution),
    restoreBuild: () => picker.distributions.set(selection.distributionId, listed),
    withdrawGrant: () => grants.delete(selection.key),
    restoreGrant: () => grants.set(selection.key, grant),
    jobs,
    start,
    async slice() {
      await start();
      const completed = jobs.completed("plate1");
      if (!completed) throw new Error(JSON.stringify(jobs.state("plate1")));
      return completed;
    },
  };
}
