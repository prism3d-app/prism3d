import { expect, test } from "bun:test";
import { Blob as NativeBlob } from "node:buffer";
import { writeArchive } from "@prism3d/shared/archive";
import { BrowserRuntime } from "@prism3d/shared/runtime";
import { ModelReader, OpenModel } from "../open-model";
import { type Input, inputAnswer, type Limits, type Overrides } from "../plate-input";
import type { Selection } from "../plate-plans";
import { type ToWorker, WorkerSide } from "../worker-side";

const a = { distributionId: "alpha", key: "build1-target1-profiles1", slots: 2 };
const b = { ...a, distributionId: "beta" };
const limits: Limits = {
  tools: 2,
  maxInputBytes: 72,
  features: ["paint", "modifier", "negative", "multiMaterial", "localSettings", "layerHeights"],
};
const edits = {
  materials: [1, 0],
  layerHeights: [
    { z: 0, height: 0.2 },
    { z: 4, height: 0.1 },
  ],
};
const settings = {
  distributionId: "alpha",
  machine: { temperature: 30 },
  process: { walls: 2 },
  filaments: [{ heat: 200 }, { heat: 210 }],
  local: { i1: { walls: 3 }, "i1.p0.f0": { walls: 4 }, "i1.p1.f0": { walls: 6 } },
};

// Capture at the SDK validate boundary, not a fake engine execution.
function adapter(selection: Selection, caps = limits) {
  return {
    selection,
    limits: caps,
    settings: [
      { scope: "machine", key: "temperature" },
      { scope: "process", key: "walls" },
      { scope: "filament", key: "heat" },
    ] as const,
    async validate({ plate, meshes }: Input, overrides: Overrides) {
      const objects: unknown = JSON.parse(plate);
      return { status: "ready" as const, checked: { objects, meshes, overrides } };
    },
  };
}

const model = `<object id="7"><components>
  <component objectid="1" transform="1 0 0 0 1 0 0 0 1 2 3 0"/>
  <component objectid="2"/></components></object>`;
const volume = `<object id="7"><metadata key="extruder" value="2"/>
  <metadata key="foreign_speed" value="saved"/>
  <part id="1" subtype="normal_part"/><part id="2" subtype="modifier_part"/></object>`;
function mesh(id: number, paint: string) {
  return `<object id="${id}"><mesh><vertices><vertex x="0" y="0" z="0"/>
    <vertex x="3" y="0" z="0"/><vertex x="0" y="2" z="1"/></vertices>
    <triangles><triangle v1="2" v2="0" v3="1" ${paint}/></triangles></mesh></object>`;
}
function plate(number: number, instances: number[]) {
  const rows = instances.map(
    (index) => `<model_instance><metadata key="object_id" value="7"/>
    <metadata key="instance_id" value="${index}"/></model_instance>`,
  );
  return `<plate><metadata key="plater_id" value="${number}"/>${rows.join("")}</plate>`;
}
async function project(paint = 'paint_color="4"', table = volume, extra: Record<string, string> = {}) {
  const parts = {
    "[Content_Types].xml": `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>`,
    "_rels/.rels": `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="root" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel" Target="/3D/a.model"/></Relationships>`,
    "3D/a.model": `<model xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">
      <resources>${mesh(1, paint)}${mesh(2, "")}${model}</resources>
      <build><item objectid="7"/><item objectid="7" transform="0 1 0 2 0 0 0 0 1 250 20 4"/>
      <item objectid="7" transform="1 0 0 0 1 0 0 0 1 300 20 0"/></build></model>`,
    "Metadata/project_settings.config": JSON.stringify({
      printable_area: ["0x0", "200x0", "200x100", "0x100"],
      start_gcode: "not executable",
    }),
    "Metadata/model_settings.config": `<config>${table}${plate(2, [1, 2])}${plate(1, [0])}</config>`,
    ...extra,
  };
  const file = await writeArchive(
    new Map(Object.entries(parts).map(([path, text]) => [path, new TextEncoder().encode(text)])),
  );
  return new NativeBlob([await file.arrayBuffer()]);
}

// Exercise refusal and transfer paths in process. The round trip and Library cases use the real module worker.
class ModelPort extends EventTarget {
  readonly side = new WorkerSide((message, transfer = []) => {
    const data = structuredClone(message, { transfer });
    this.dispatchEvent(new MessageEvent("message", { data }));
  });
  postMessage(message: ToWorker) {
    void this.side.receive(message).catch(() => this.dispatchEvent(new Event("error")));
  }
  terminate() {}
}

async function session(...args: Parameters<typeof project>) {
  const open = new OpenModel("plates.3mf", await project(...args), () => new ModelPort());
  await open.opened;
  open.plans.edit(2, edits);
  open.plans.select(2, a);
  return open;
}

test("switching A → B → A keeps plate-local geometry, active settings and original worker meshes separate", async () => {
  const open = new OpenModel("plates.3mf", await project());
  const { plans } = open;
  try {
    await open.opened;
    plans.edit(2, edits);
    plans.select(2, a);
    plans.select(1, b);
    plans.edit(1, edits);
    const sibling = await plans.prepare(1, adapter(b));
    if (sibling.status !== "ready") throw new Error(sibling.reason);
    expect(sibling.checked.objects).toMatchObject({ id: "plate1", objects: [{ id: "i0" }] });
    const before = await open.preview(2);
    const changes = structuredClone(settings);
    expect(plans.configure(2, a, changes)).toBe(true);
    changes.local.i1.walls = 33;
    const first = await plans.prepare(2, adapter(a));
    if (first.status !== "ready") throw new Error(first.reason);
    const { objects, meshes, overrides } = first.checked;
    expect(overrides).toEqual(settings);
    expect(first.revision).toBe(3);
    expect(objects).toEqual(expectedPlate());
    const triangle = new Uint8Array(new Float32Array([0, 2, 1, 0, 0, 0, 3, 0, 0]).buffer);
    expect([...meshes]).toEqual([
      ["mesh0", triangle],
      ["mesh1", triangle],
    ]);
    meshes.get("mesh0")?.fill(0);
    plans.select(2, b);
    expect(plans.configure(2, a, settings)).toBe(false);
    expect(plans.configure(2, b, settings)).toBe(false);
    const second = await plans.prepare(2, adapter(b));
    if (second.status !== "ready") throw new Error(second.reason);
    expect(second.checked.overrides).toEqual({
      distributionId: "beta",
      machine: {},
      process: {},
      filaments: [{}, {}],
      local: {},
    });
    expect(second.checked.objects).toEqual(objects);
    plans.configure(2, b, { ...settings, distributionId: "beta", process: { walls: 8 } });
    plans.select(2, a);
    const back = await plans.prepare(2, adapter(a));
    if (back.status !== "ready") throw new Error(back.reason);
    expect(back.checked).toEqual({
      objects,
      meshes: new Map([
        ["mesh0", triangle],
        ["mesh1", triangle],
      ]),
      overrides: settings,
    });
    expect(back.source).toEqual(first.source);
    expect(back.revision).toBe(6);
    expect([first.current(), second.current(), sibling.current(), back.current()]).toEqual([false, false, true, true]);
    expect((await open.preview(2))?.result).toEqual(before?.result);
    expect(await open.preparePlate(2)).toEqual({ status: "unsupported" });
    plans.edit(2, { ...edits, materials: [0, 0] });
    expect(back.current()).toBe(false);
    expect(sibling.current()).toBe(true);
  } finally {
    open.close();
  }
});

function expectedPlate() {
  return {
    id: "plate2",
    units: "mm",
    ...edits,
    objects: [
      {
        id: "i1",
        parts: [
          {
            id: "i1.p0.f0",
            kind: "solid",
            mesh: "mesh0",
            material: 1,
            paint: [{ face: 0, material: 0 }],
            transform: [0, 2, 0, 16, 1, 0, 0, 22, 0, 0, 1, 4],
          },
          {
            id: "i1.p1.f0",
            kind: "modifier",
            mesh: "mesh1",
            material: null,
            paint: [],
            transform: [0, 2, 0, 10, 1, 0, 0, 20, 0, 0, 1, 4],
          },
        ],
      },
      {
        id: "i2",
        parts: [
          {
            id: "i2.p0.f0",
            kind: "solid",
            mesh: "mesh0",
            material: 1,
            paint: [{ face: 0, material: 0 }],
            transform: [1, 0, 0, 62, 0, 1, 0, 23, 0, 0, 1, 0],
          },
          {
            id: "i2.p1.f0",
            kind: "modifier",
            mesh: "mesh1",
            material: null,
            paint: [],
            transform: [1, 0, 0, 60, 0, 1, 0, 20, 0, 0, 1, 0],
          },
        ],
      },
    ],
  };
}

test("a Library snapshot names the selected earlier revision and becomes unusable on access loss", async () => {
  const file = await project();
  // As in the device tests the Blob must survive a real worker transfer, unlike happy-dom's Blob.
  class Original extends Response {
    override async blob() {
      return file;
    }
  }
  const runtime = new BrowserRuntime({
    installed: [{ id: "projects", apiBase: "/api/projects/" }],
    fetch: async () => new Original(),
  });
  runtime.setSession({ epoch: 1, access: { role: "admin", profile: "maker", version: 1 } });
  const saved = {
    projectId: "p",
    projectTitle: "Kit",
    fileId: "file",
    revisionId: "earlier",
    revision: 2,
    fileName: "kit.3mf",
  };
  const reader = new ModelReader(runtime.openWork);
  const open = reader.openLibrary(runtime, saved);
  try {
    expect(await open.opened).toMatchObject({ status: "ready" });
    open.plans.select(2, a);
    open.plans.edit(2, edits);
    const result = await open.plans.prepare(2, adapter(a));
    if (result.status !== "ready") throw new Error(result.reason);
    expect(result.source).toEqual(saved);
    runtime.setSession(null);
    expect(result.current()).toBe(false);
    expect(open.plans.read(2)).toBeUndefined();
  } finally {
    reader.cancel();
  }
});

test("an STL gives the validation step its original corners without re-encoding a file", async () => {
  const file = new NativeBlob([
    `solid test
    facet normal 0 0 1
      outer loop
        vertex 1 2 3
        vertex 4 2 3
        vertex 1 8 3
      endloop
    endfacet
  endsolid test`,
  ]);
  const open = new OpenModel("solid.stl", file, () => new ModelPort());
  try {
    await open.opened;
    const target = { ...a, slots: 1 };
    open.plans.select(1, target);
    const result = await open.plans.prepare(1, adapter(target));
    if (result.status !== "ready") throw new Error(result.reason);
    expect(result.checked.objects).toEqual({
      id: "plate1",
      units: "mm",
      materials: [0],
      layerHeights: [],
      objects: [
        {
          id: "i0",
          parts: [
            {
              id: "i0.p0.f0",
              mesh: "mesh0",
              kind: "solid",
              paint: [],
              material: 0,
              transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0],
            },
          ],
        },
      ],
    });
    expect(result.checked.meshes.get("mesh0")).toEqual(
      new Uint8Array(new Float32Array([1, 2, 3, 4, 2, 3, 1, 8, 3]).buffer),
    );
    expect(await open.plans.prepare(1, adapter(target, { ...limits, maxInputBytes: 35 }))).toEqual({
      status: "refused",
      reason: "too-large",
    });
  } finally {
    open.close();
  }
});

test.each(limits.features)("missing %s prevents validation without clearing edits", async (feature) => {
  const table = feature === "negative" ? volume.replace("modifier_part", "negative_part") : volume;
  const open = await session(undefined, table);
  try {
    open.plans.configure(2, a, settings);
    const caps = { ...limits, features: limits.features.filter((name) => name !== feature) };
    expect(await open.plans.prepare(2, adapter(a, caps))).toEqual({ status: "refused", reason: feature });
    expect(open.plans.read(2)).toEqual({ selection: a, overrides: settings, edits, revision: 3 });
  } finally {
    open.close();
  }
});

test.each([
  ['paint_seam="4"', volume, "face-attribute"],
  ['paint_color="841"', volume, "face-attribute"],
  ['paint_color="C"', volume, "face-attribute"],
  ['paint_color="0C"', volume, "material"],
  ["", volume.replace("modifier_part", "support_blocker"), "volume"],
  ["", volume.replace("modifier_part", "unknown"), "volume"],
  ["", volume.replace('value="2"', 'value="3"'), "material"],
] as const)("unrepresentable source %# stays open with a specific refusal", async (paint, table, reason) => {
  const open = await session(paint, table);
  try {
    expect(await open.plans.prepare(2, adapter(a))).toEqual({ status: "refused", reason });
    expect(await open.items(2, 0)).toMatchObject([{ index: 1 }, { index: 2 }]);
  } finally {
    open.close();
  }
});

test("without volume metadata both leaves stay solid in the same object", async () => {
  const open = await session("", "");
  try {
    const result = await open.plans.prepare(2, adapter(a));
    if (result.status !== "ready") throw new Error(result.reason);
    expect(result.checked.objects).toMatchObject({
      objects: [
        {
          id: "i1",
          parts: [
            { id: "i1.p0.f0", kind: "solid", material: 0 },
            { id: "i1.p1.f0", kind: "solid", material: 0 },
          ],
        },
        {
          id: "i2",
          parts: [
            { id: "i2.p0.f0", kind: "solid", material: 0 },
            { id: "i2.p1.f0", kind: "solid", material: 0 },
          ],
        },
      ],
    });
  } finally {
    open.close();
  }
});

test("a native face range rebases color onto its own binary span without painting the negative", async () => {
  const solid = mesh(7, 'paint_color="8"').replace("<triangles>", '<triangles><triangle v1="0" v2="1" v3="2"/>');
  const table = `<object id="7"><volume firstid="0" lastid="0"><metadata key="volume_type" value="NegativeVolume"/></volume>
    <volume firstid="1" lastid="1"><metadata key="extruder" value="1"/></volume></object>`;
  const open = await session("", table, {
    "3D/a.model": `<model xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">
    <resources>${solid}</resources><build><item objectid="7"/><item objectid="7" transform="1 0 0 0 1 0 0 0 1 250 30 0"/>
    <item objectid="7" printable="0"/></build></model>`,
  });
  try {
    const result = await open.plans.prepare(2, adapter(a));
    if (result.status !== "ready") throw new Error(result.reason);
    expect(result.checked.objects).toMatchObject({
      objects: [
        {
          id: "i1",
          parts: [
            { id: "i1.p0.f0", mesh: "mesh0", kind: "negative", material: null, paint: [] },
            { id: "i1.p0.f1", mesh: "mesh1", kind: "solid", material: 0, paint: [{ face: 0, material: 1 }] },
          ],
        },
      ],
    });
    expect(result.checked.meshes.get("mesh0")).toEqual(
      new Uint8Array(new Float32Array([0, 0, 0, 3, 0, 0, 0, 2, 1]).buffer),
    );
    expect(result.checked.meshes.get("mesh1")).toEqual(
      new Uint8Array(new Float32Array([0, 2, 1, 0, 0, 0, 3, 0, 0]).buffer),
    );
  } finally {
    open.close();
  }
});

test("uninterpreted layer ranges are reported before preparation and still block geometry-only slicing", async () => {
  const path = "Metadata/layer_config_ranges.xml";
  const open = await session("", volume, { [path]: "<objects/>" });
  try {
    expect(await open.warnings(0)).toEqual([{ kind: "settings", path, key: null }]);
    expect(await open.plans.prepare(2, adapter(a))).toEqual({ status: "refused", reason: "source-settings" });
    expect(open.plans.read(2)?.edits).toEqual(edits);
  } finally {
    open.close();
  }
});

test("a late validation cannot revive a superseded selection or a closed model", async () => {
  const open = await session();
  const { plans } = open;
  const started = Promise.withResolvers<AbortSignal>();
  const delayed = Promise.withResolvers<void>();
  try {
    const pending = plans.prepare(2, {
      ...adapter(a),
      async validate(_: Input, __: Overrides, signal: AbortSignal) {
        started.resolve(signal);
        await delayed.promise;
        return { status: "ready", checked: 1 };
      },
    });
    const signal = await started.promise;
    plans.select(2, b);
    plans.select(2, a);
    delayed.resolve();
    expect(signal.aborted).toBe(true);
    expect(await pending).toEqual({ status: "refused", reason: "stale" });
    const result = await plans.prepare(2, adapter(a));
    if (result.status !== "ready") throw new Error(result.reason);
    open.close();
    expect(result.current()).toBe(false);
    expect(plans.select(2, b)).toBe(false);
  } finally {
    delayed.resolve();
    open.close();
  }
});

test("invalid edits, foreign scopes, missing pins and validation failures cannot silently select defaults", async () => {
  const open = await session();
  const { plans } = open;
  try {
    expect(plans.select(2, { ...a, slots: 0 })).toBe(false);
    expect(plans.edit(2, { ...edits, layerHeights: [...edits.layerHeights, { z: 4, height: 0.1 }] })).toBe(false);
    expect(plans.edit(2, { ...edits, layerHeights: [{ z: 0, height: NaN }] })).toBe(false);
    expect(plans.edit(2, { ...edits, materials: [-1] })).toBe(false);
    expect(plans.read(2)?.revision).toBe(2);
    expect(await plans.prepare(2, adapter({ ...a, key: "other-build" }))).toEqual({
      status: "refused",
      reason: "selection",
    });
    expect(await plans.prepare(2, adapter(a, { ...limits, maxInputBytes: 71 }))).toEqual({
      status: "refused",
      reason: "too-large",
    });
    expect(await plans.prepare(2, adapter(a, { ...limits, tools: 1 }))).toEqual({
      status: "refused",
      reason: "material",
    });
    plans.configure(2, a, { ...settings, local: { i0: { walls: 2 } } });
    expect(await plans.prepare(2, adapter(a))).toEqual({ status: "refused", reason: "localSettings" });
    plans.configure(2, a, settings);
    const incompatible = await plans.prepare(2, {
      ...adapter(a),
      async validate() {
        return { status: "refused", reason: "settings", at: "i1.walls" };
      },
    });
    expect(incompatible).toEqual({ status: "refused", reason: "settings", at: "i1.walls" });
    expect(
      await plans.prepare(2, {
        ...adapter(a),
        async validate() {
          throw new Error("catalog unavailable");
        },
      }),
    ).toEqual({ status: "refused", reason: "unavailable" });
    expect(await plans.prepare(2, adapter(a))).toMatchObject({ status: "ready", checked: { overrides: settings } });
    plans.select(2, { ...a, slots: 1 });
    expect(await plans.prepare(2, adapter({ ...a, slots: 1 }))).toEqual({ status: "refused", reason: "material" });
  } finally {
    open.close();
  }
});

test("an unknown or partial worker answer is never a plate", () => {
  expect(inputAnswer(undefined)).toBe("unavailable");
  expect(inputAnswer({ plate: "{}", meshes: new Map() })).toBe("unavailable");
  expect(inputAnswer({ plate: "{}", meshes: new Map([["mesh0", new Uint8Array(35)]]) })).toBe("geometry");
});

test.each([
  [{ machine: { walls: 4 } }, "machine.walls"],
  [{ filaments: [{}, { temperature: 3 }] }, "filaments.1.temperature"],
  [{ local: { i1: { heat: 5 } } }, "i1.heat"],
] as const)("unsupported native setting %# stays with its own engine", async (change, at) => {
  const open = await session();
  const { plans } = open;
  try {
    const saved = { ...settings, ...change };
    plans.configure(2, a, saved);
    expect(await plans.prepare(2, adapter(a))).toEqual({ status: "refused", reason: "settings", at });
    plans.select(2, b);
    expect(await plans.prepare(2, adapter(b))).toMatchObject({
      status: "ready",
      checked: { overrides: { distributionId: "beta" } },
    });
    plans.select(2, a);
    expect(plans.read(2)?.overrides).toEqual(saved);
  } finally {
    open.close();
  }
});
