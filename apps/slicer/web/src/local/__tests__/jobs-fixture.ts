import { writeArchive } from "@prism3d/shared/archive";
import { BrowserRuntime, type BrowserSliceGrant } from "@prism3d/shared/runtime";
import type { EngineChoices } from "../../availability/preferences";
import { OpenModel } from "../../open/open-model";
import { describeLocal, type LocalJob } from "../plate";
import { description, job } from "./metadata";

// Two synthetic plates with distinguishable geometry. Both go through the real model worker.
export async function twoPlateFile() {
  const object = (id: number) => `<object id="${id}"><mesh><vertices>
    <vertex x="1" y="2" z="3"/><vertex x="${id * 10}" y="2" z="3"/><vertex x="1" y="8" z="3"/>
    </vertices><triangles><triangle v1="0" v2="1" v3="2"/></triangles></mesh></object>`;
  const plate = (id: number) => `<plate><metadata key="plater_id" value="${id}"/>
    <model_instance><metadata key="object_id" value="${id}"/><metadata key="instance_id" value="0"/>
    </model_instance></plate>`;
  const parts = {
    "[Content_Types].xml": `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>`,
    "_rels/.rels": `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="root" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel" Target="/3D/a.model"/></Relationships>`,
    "3D/a.model": `<model xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">
      <resources>${object(1)}${object(2)}</resources>
      <build><item objectid="1"/><item objectid="2" transform="1 0 0 0 1 0 0 0 1 240 0 0"/></build></model>`,
    "Metadata/project_settings.config": JSON.stringify({ printable_area: ["0x0", "200x0", "200x100", "0x100"] }),
    "Metadata/model_settings.config": `<config>${plate(1)}${plate(2)}</config>`,
  };
  const bytes = new Map(Object.entries(parts).map(([name, text]) => [name, new TextEncoder().encode(text)]));
  return writeArchive(bytes);
}

export async function twoPlates() {
  const model = new OpenModel("triangles.3mf", await twoPlateFile());
  const opened = await model.opened;
  if (opened?.status !== "ready") throw new Error(opened?.status);
  return model;
}

export async function textEntry() {
  const selection = { ...description.selection, format: "gcode" };
  const engine = { ...description, selection, maxOutputBytes: 128 };
  const entry = await describeLocal(engine);
  if (entry.status !== "ready") throw new Error(entry.reason);
  const { availability, timeoutMs, source } = job(entry.selection);
  const access = new AbortController();
  const options = {
    engine,
    availability,
    timeoutMs,
    lifetime: access.signal,
    source: () => ({
      ...source(),
      worker: async () => new Worker(new URL("./text.worker.ts", import.meta.url), { type: "module" }),
    }),
  };
  return { entry, options, access };
}

export function testHost(model: OpenModel, options: BrowserSliceGrant & Pick<LocalJob, "availability">) {
  const runtime = new BrowserRuntime({
    installed: [{ id: "slicer", apiBase: "/api/slicer/" }],
    browserSlice: () => options,
  });
  runtime.setSession({ epoch: 1, access: { role: "user", profile: "fixture", version: 1, printer_ids: [] } });
  runtime.openWork.hold(model);
  const choices: EngineChoices = {
    status: "ready",
    runtime,
    enabled: new Set(["one"]),
    availability: options.availability,
    setEnabled: async () => "invalid",
  };
  return choices;
}
