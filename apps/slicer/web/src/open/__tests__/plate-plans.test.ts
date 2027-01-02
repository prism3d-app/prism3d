import { expect, test } from "bun:test";
import { Blob as NativeBlob } from "node:buffer";
import { BrowserRuntime } from "@prism3d/shared/runtime";
import type { ValidationVolume } from "../../physical-target/reference-volume";
import { ModelReader } from "../model-reader";
import { OpenModel } from "../open-model";
import { partKey } from "../part-placements";
import { type Input, inputAnswer, type Limits, type Overrides } from "../plate-input";
import type { Selection } from "../plate-plans";
import { type ToWorker, WorkerSide } from "../worker-side";
import { mesh, plate, plateProject } from "./plate-project";

const a = { distributionId: "alpha", key: "build1-target1-profiles1", slots: 2 };
const b = { ...a, distributionId: "beta" };
const manualTarget = { modelId: "catalog:fixture", surfaceId: null, nozzleId: "nozzle:retired" };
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

function project(paint = 'paint_color="4"', table = volume, extra?: Record<string, string>) {
  return plateProject(`${mesh(1, paint)}${mesh(2, "")}${model}`, table, extra);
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
  open.plans.edit("plate2", edits);
  open.plans.select("plate2", a);
  return open;
}

test("an occurrence override changes the solid default, never the face, modifier or other copy", async () => {
  const open = await session('paint_color="8"');
  try {
    const { plans } = open;
    const ref = (await open.items("plate2", 0))?.[0]?.ref;
    if (!ref) throw new Error("Missing part");
    const pending = plans.untilEdited("plate2");
    expect(open.command({ type: "assign-filament", plate: "plate2", ref, slot: 0 })).toBe(true);
    expect(pending?.aborted).toBe(true);
    const result = await plans.prepare("plate2", adapter(a));
    if (result.status !== "ready") throw new Error(result.reason);
    expect(result.checked.objects).toMatchObject({
      materials: [1, 0],
      objects: [
        { parts: [{ material: 0, paint: [{ face: 0, material: 1 }] }, { material: null }] },
        { parts: [{ material: 1, paint: [{ face: 0, material: 1 }] }, { material: null }] },
      ],
    });
    expect(open.command({ type: "undo" })).toBe(true);
    expect(plans.assigned("plate2", ref)).toBeUndefined();
    expect(open.command({ type: "redo" })).toBe(true);
    expect(plans.assigned("plate2", ref)).toBe(0);
    expect(open.command({ type: "assign-filament", plate: "plate2", ref, slot: 2 })).toBe(false);
  } finally {
    open.close();
  }
});

test("a rotated multi-leaf occurrence is checked in the destination's plate-local space", async () => {
  const open = await session();
  const volume: ValidationVolume = {
    kind: "target",
    name: "Test volume",
    volume: {
      outlineMm: [
        [0, 0],
        [300, 0],
        [300, 30],
        [0, 30],
      ],
      heightMm: 300,
      keepOutsMm: [
        [
          [16.5, 22],
          [21, 22],
          [21, 29],
          [16.5, 29],
        ],
      ],
    },
  };
  try {
    const plate1 = await open.parts.volume.check("plate1", volume).result;
    const plate2 = await open.parts.volume.check("plate2", volume).result;
    expect(plate1).toEqual({ outside: [], unverified: false });
    // A component, not its build origin, reaches the synthetic exclusion.
    expect(plate2?.outside.map(({ part }) => part.index)).toEqual([1]);
    expect(plate2?.unverified).toBe(false);
  } finally {
    open.close();
  }
});

test("switching A → B → A keeps plate-local geometry, active settings and original worker meshes separate", async () => {
  const open = new OpenModel("plates.3mf", await project());
  const { plans } = open;
  try {
    await open.opened;
    plans.edit("plate2", edits);
    plans.select("plate2", a);
    plans.select("plate1", b);
    plans.edit("plate1", edits);
    const sibling = await plans.prepare("plate1", adapter(b));
    if (sibling.status !== "ready") throw new Error(sibling.reason);
    expect(sibling.checked.objects).toMatchObject({ id: "plate1", objects: [{ id: "i0" }] });
    const before = await open.preview("plate2");
    const changes = structuredClone(settings);
    expect(plans.configure("plate2", a, changes)).toBe(true);
    changes.local.i1.walls = 33;
    const first = await plans.prepare("plate2", adapter(a));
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
    plans.select("plate2", b);
    expect(plans.configure("plate2", a, settings)).toBe(false);
    expect(plans.configure("plate2", b, settings)).toBe(false);
    const second = await plans.prepare("plate2", adapter(b));
    if (second.status !== "ready") throw new Error(second.reason);
    expect(second.checked.overrides).toEqual({
      distributionId: "beta",
      machine: {},
      process: {},
      filaments: [{}, {}],
      local: {},
    });
    expect(second.checked.objects).toEqual(objects);
    plans.configure("plate2", b, { ...settings, distributionId: "beta", process: { walls: 8 } });
    plans.select("plate2", a);
    const back = await plans.prepare("plate2", adapter(a));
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
    expect((await open.preview("plate2"))?.result).toEqual(before?.result);
    expect(await open.preparePlate("plate2")).toEqual({ status: "unsupported" });
    plans.edit("plate2", { ...edits, materials: [0, 0] });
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

test("plate order and source numbers are independent of editor IDs, including after undo and redo", async () => {
  const file = await project(undefined, volume, {
    "Metadata/model_settings.config": `<config>${volume}${plate(7, [1, 2])}${plate(1, [0])}</config>`,
  });
  const open = new OpenModel("sparse.3mf", file);
  try {
    expect(await open.opened).toMatchObject({ status: "ready" });
    type Row = OpenModel["plates"][number];
    const first: Row = { id: "plate1", number: 1, sourceNumber: 1, items: 1, name: null, locked: false };
    const second: Row = { id: "plate2", number: 2, sourceNumber: 7, items: 2, name: null, locked: false };
    const empty: Row = { id: "plate3", number: 2, sourceNumber: null, items: 0, name: null, locked: false };
    expect(open.plates).toEqual([first, second]);
    expect(open.command({ type: "insert-plate", index: 1 })).toBe(true);
    expect(open.plates).toEqual([first, empty, { ...second, number: 3 }]);
    expect(await open.items("plate3", 0)).toEqual([]);
    expect((await open.preview("plate3"))?.result).toMatchObject({ status: "ready", bodies: [] });
    expect(await open.preparePlate("plate3")).toEqual({ status: "unavailable" });

    const lifetime = open.plans.untilEdited("plate2");
    expect(open.command({ type: "reorder-plate", plate: "plate2", index: 0 })).toBe(true);
    expect(open.plates).toEqual([
      { ...second, number: 1 },
      { ...first, number: 2 },
      { ...empty, number: 3 },
    ]);
    expect(open.plans.read("plate2")?.revision).toBe(0);
    expect(lifetime?.aborted).toBe(false);
    expect(await open.items("plate2", 0)).toMatchObject([{ index: 1 }, { index: 2 }]);
    expect((await open.preview("plate2"))?.result).toMatchObject({
      status: "ready",
      bodies: [{ id: "3mf:1:0" }, { id: "3mf:1:1" }, { id: "3mf:2:0" }, { id: "3mf:2:1" }],
    });

    expect(open.command({ type: "undo" })).toBe(true);
    expect(open.plates).toEqual([first, empty, { ...second, number: 3 }]);
    expect(open.command({ type: "undo" })).toBe(true);
    expect(open.plates).toEqual([first, second]);
    expect(open.command({ type: "redo" })).toBe(true);
    expect(open.plates).toEqual([first, empty, { ...second, number: 3 }]);
    expect(open.command({ type: "redo" })).toBe(true);
    expect(open.plates).toEqual([
      { ...second, number: 1 },
      { ...first, number: 2 },
      { ...empty, number: 3 },
    ]);
  } finally {
    open.close();
  }
});

test("lock metadata and history retain a prepared plan and its current revision", async () => {
  const open = await session();
  try {
    const before = open.plans.read("plate2");
    const prepared = await open.plans.prepare("plate2", adapter(a));
    if (prepared.status !== "ready") throw new Error(prepared.reason);
    expect(open.command({ type: "set-plate-lock", plate: "plate2", locked: true })).toBe(true);
    expect(open.plans.read("plate2")).toEqual(before);
    expect(prepared.current()).toBe(true);
    expect(open.command({ type: "undo" })).toBe(true);
    expect(open.command({ type: "redo" })).toBe(true);
    expect(open.plans.read("plate2")).toEqual(before);
    expect(prepared.current()).toBe(true);
  } finally {
    open.close();
  }
});

test("removing and restoring a populated plate keeps its plan but never revives a prepared result", async () => {
  const open = await session();
  try {
    const { plans } = open;
    plans.select("plate1", b);
    plans.edit("plate1", edits);
    const sibling = await plans.prepare("plate1", adapter(b));
    const original = await plans.prepare("plate2", adapter(a));
    if (sibling.status !== "ready" || original.status !== "ready") throw new Error("Expected two prepared plates");
    expect(open.command({ type: "remove-plate", plate: "plate2" })).toBe(true);
    expect(plans.read("plate2")).toBeUndefined();
    expect(original.current()).toBe(false);
    expect(open.command({ type: "undo" })).toBe(true);
    expect(plans.read("plate2")).toMatchObject({ selection: a, edits, revision: 4 });
    expect(original.current()).toBe(false);
    const restored = await plans.prepare("plate2", adapter(a));
    if (restored.status !== "ready") throw new Error(restored.reason);
    expect(restored.checked).toEqual(original.checked);
    expect(open.command({ type: "redo" })).toBe(true);
    expect(restored.current()).toBe(false);
    expect(sibling.current()).toBe(true);
    expect(plans.read("plate1")?.revision).toBe(2);
  } finally {
    open.close();
  }
});

test("refused commands do not change the snapshot, revision or next undo step", async () => {
  const open = await session();
  try {
    const before = open.plates;
    expect(open.command({ type: "rename-plate", plate: "plate2", name: "  " })).toBe(false);
    expect(open.command({ type: "rename-plate", plate: "plate2", name: "a".repeat(257) })).toBe(false);
    expect(open.command({ type: "remove-plate", plate: "plate8" })).toBe(false);
    expect(open.command({ type: "reorder-plate", plate: "plate2", index: 1 })).toBe(false);
    expect(open.command({ type: "reorder-plate", plate: "plate2", index: -1 })).toBe(false);
    expect(open.command({ type: "insert-plate", index: 2.5 })).toBe(false);
    expect(open.plates).toEqual(before);
    expect(open.plans.read("plate2")?.revision).toBe(2);
    expect(open.command({ type: "undo" })).toBe(true);
    expect(open.plans.read("plate2")).toMatchObject({ selection: null, edits, revision: 3 });
    expect(open.command({ type: "redo" })).toBe(true);
    expect(open.plans.read("plate2")).toMatchObject({ selection: a, edits, revision: 4 });
  } finally {
    open.close();
  }
});

test("a new edit drops the redo branch without reusing the abandoned plate ID", async () => {
  const open = await session();
  try {
    expect(open.command({ type: "insert-plate", index: 2 })).toBe(true);
    expect(open.command({ type: "undo" })).toBe(true);
    expect(open.command({ type: "insert-plate", index: 2 })).toBe(true);
    expect(open.plates.map(({ id }) => id)).toEqual(["plate1", "plate2", "plate4"]);
    expect(open.command({ type: "redo" })).toBe(false);
  } finally {
    open.close();
  }
});

test("the last populated plate cannot be removed", async () => {
  const open = await session();
  try {
    expect(open.command({ type: "remove-plate", plate: "plate1" })).toBe(true);
    expect(open.command({ type: "remove-plate", plate: "plate2" })).toBe(false);
    expect(open.plates.map(({ id }) => id)).toEqual(["plate2"]);
  } finally {
    open.close();
  }
});

test("one document target uses the same history as a plate edit even when no engine is selected", async () => {
  const open = new OpenModel("plates.3mf", await project(), () => new ModelPort());
  try {
    expect(await open.opened).toMatchObject({ status: "ready" });
    expect(open.physicalTarget).toBeNull();
    expect(open.setPhysicalTarget(null)).toBe(false);
    expect(open.setPhysicalTarget({ ...manualTarget, modelId: " " })).toBe(false);
    const supplied = { ...manualTarget };
    expect(open.setPhysicalTarget(supplied)).toBe(true);
    expect(open.history.discard).toBe(true);
    supplied.modelId = "changed-by-caller";
    expect(open.physicalTarget).toEqual(manualTarget);
    expect(open.command({ type: "rename-plate", plate: "plate1", name: "Lower" })).toBe(true);
    expect(open.setPhysicalTarget(null)).toBe(true);
    expect(open.plans.read("plate1")?.selection).toBeNull();
    expect(open.plans.read("plate2")?.selection).toBeNull();
    expect(open.command({ type: "undo" })).toBe(true);
    expect(open.physicalTarget).toEqual(manualTarget);
    const stamp = open.editStamp;
    expect(open.setPhysicalTarget({ ...manualTarget })).toBe(false);
    expect(open.editStamp).toBe(stamp);
    expect(open.command({ type: "undo" })).toBe(true);
    expect(open.plates[0]?.name).toBeNull();
    expect(open.physicalTarget).toEqual(manualTarget);
    expect(open.command({ type: "undo" })).toBe(true);
    expect(open.physicalTarget).toBeNull();
    expect(open.history.discard).toBe(false);
    expect(open.command({ type: "redo" })).toBe(true);
    expect(open.physicalTarget).toEqual(manualTarget);
    expect(open.command({ type: "redo" })).toBe(true);
    expect(open.plates[0]?.name).toBe("Lower");
    expect(open.command({ type: "redo" })).toBe(true);
    expect(open.physicalTarget).toBeNull();
  } finally {
    open.close();
  }
});

test("changing hardware expires prepared slices without changing engine plans or placement on either plate", async () => {
  const open = new OpenModel("plates.3mf", await project(), () => new ModelPort());
  try {
    expect(await open.opened).toMatchObject({ status: "ready" });
    const plates = ["plate1", "plate2"] as const;
    const before = await Promise.all(
      plates.map(async (plate) => {
        const selection = plate === "plate1" ? a : b;
        const local = plate === "plate1" ? {} : settings.local;
        const overrides: Overrides = { ...settings, distributionId: selection.distributionId, local };
        expect(open.plans.select(plate, selection)).toBe(true);
        expect(open.plans.edit(plate, edits)).toBe(true);
        expect(open.plans.configure(plate, selection, overrides)).toBe(true);
        const prepared = await open.plans.prepare(plate, adapter(selection));
        if (prepared.status !== "ready") throw new Error(prepared.reason);
        const result = (await open.preview(plate))?.result;
        if (result?.status !== "ready") throw new Error("Missing placement scene");
        const geometry = open.parts.placement.geometryRevision(plate);
        return { plate, prepared, result, geometry, selection, overrides };
      }),
    );
    expect(open.setPhysicalTarget(manualTarget)).toBe(true);
    for (const { plate, prepared, result, geometry, selection, overrides } of before) {
      expect(prepared.current()).toBe(false);
      expect(open.plans.read(plate)).toMatchObject({ selection, edits, overrides });
      expect(open.parts.placement.geometryRevision(plate)).toBe(geometry);
      expect((await open.preview(plate))?.result).toEqual(result);
    }
  } finally {
    open.close();
  }
});

test("reopening an editable snapshot restores every saved plate, the manual target and both namespaces, not live history", async () => {
  const reader = new ModelReader(new BrowserRuntime({ installed: [] }).openWork);
  const open = reader.open("plates.3mf", await project());
  try {
    expect(await open.opened).toMatchObject({ status: "ready" });
    const { plans } = open;
    plans.edit("plate2", edits);
    plans.select("plate2", a);
    plans.configure("plate2", a, settings);
    plans.select("plate2", b);
    const beta = { ...settings, distributionId: "beta", process: { walls: 8 } };
    plans.configure("plate2", b, beta);
    const part = (await open.items("plate2", 0))?.[0]?.ref;
    if (!part) throw new Error("Missing an editable occurrence");
    expect(open.parts.setPartLock("plate2", [part], true)).toBe(true);
    expect(open.command({ type: "set-plate-lock", plate: "plate2", locked: true })).toBe(true);
    expect(open.command({ type: "rename-plate", plate: "plate2", name: "Upper" })).toBe(true);
    expect(open.command({ type: "insert-plate", index: 0 })).toBe(true);
    expect(open.command({ type: "reorder-plate", plate: "plate2", index: 0 })).toBe(true);
    expect(open.setPhysicalTarget(manualTarget)).toBe(true);
    const saved = open.editableSnapshot();
    if (!saved) throw new Error("No editable snapshot");
    expect(open.setPhysicalTarget(null)).toBe(true);
    expect(open.parts.setPartLock("plate2", [part], false)).toBe(true);
    expect(open.command({ type: "remove-plate", plate: "plate2" })).toBe(true);
    const reopened = reader.reopen(saved);
    expect(await reopened.opened).toMatchObject({ status: "ready" });
    expect(open.shown.status).toBe("closed");
    expect(reopened.plates).toEqual([
      { id: "plate2", sourceNumber: 2, number: 1, name: "Upper", items: 2, locked: true },
      { id: "plate3", sourceNumber: null, number: 2, name: null, items: 0, locked: false },
      { id: "plate1", sourceNumber: 1, number: 3, name: null, items: 1, locked: false },
    ]);
    expect(reopened.parts.lockedParts("plate2")).toEqual([part]);
    expect(reopened.parts.lockedParts("plate1")).toEqual([]);
    expect(reopened.physicalTarget).toEqual(manualTarget);
    expect(reopened.source).toBe(open.source);
    expect(reopened.command({ type: "undo" })).toBe(false);
    expect(reopened.plans.read("plate2")).toEqual({ selection: b, edits, overrides: beta, revision: 0 });
    reopened.plans.select("plate2", a);
    expect(await reopened.plans.prepare("plate2", adapter(a))).toMatchObject({
      status: "ready",
      checked: { objects: expectedPlate(), overrides: settings },
    });
    expect(reopened.command({ type: "insert-plate", index: 3 })).toBe(true);
    expect(reopened.plates.map(({ id }) => id)).toEqual(["plate2", "plate3", "plate1", "plate4"]);
  } finally {
    reader.cancel();
  }
});

test("part lock history keeps the same prepared slice revision and manual placement scene", async () => {
  const open = await session();
  try {
    const id = "plate2";
    const ready = await open.plans.prepare(id, adapter(a));
    if (ready.status !== "ready") throw new Error(ready.reason);
    const scene = (await open.preview(id))?.result;
    if (scene?.status !== "ready") throw new Error("Missing placement scene");
    const [first, second] = scene.occurrences;
    if (!first || !second) throw new Error("Missing repeated occurrences of the source model");
    const parts = [first.part, second.part];
    const placement = open.parts.placement.begin(id, scene, new Set(parts.map(partKey)));
    expect(open.parts.setPartLock(id, [first.part], true)).toBe(true);
    expect(open.parts.lockedParts(id)).toEqual([first.part]);
    expect(open.parts.setPartLock(id, parts, true)).toBe(true);
    expect(open.parts.setPartLock(id, parts, true)).toBe(false);
    expect(open.command({ type: "undo" })).toBe(true);
    expect(open.parts.lockedParts(id)).toEqual([first.part]);
    expect(open.command({ type: "redo" })).toBe(true);
    expect(open.parts.lockedParts(id)).toEqual(parts);
    expect(ready.current()).toBe(true);
    expect((await open.preview(id))?.result).toEqual(scene);
    expect(placement?.commit({ type: "translate", deltaMm: [5, 0, 0] })).toBe(true);
    expect(ready.current()).toBe(false);
  } finally {
    open.close();
  }
});

test("a part lock update refuses a stale, foreign or off-plate occurrence without changing any selected part", async () => {
  const open = new OpenModel("plates.3mf", await project(), () => new ModelPort());
  try {
    await open.opened;
    const part = (await open.items("plate2", 0))?.[0]?.ref;
    const other = (await open.items("plate1", 0))?.[0]?.ref;
    if (!part || !other) throw new Error("Missing editable parts on two plates");
    expect(open.parts.setPartLock("plate2", [part, { ...part }], true)).toBe(false);
    expect(open.parts.setPartLock("plate2", [part, other], true)).toBe(false);
    expect(open.parts.setPartLock("plate2", [], true)).toBe(false);
    expect(open.history).toEqual({ undo: false, redo: false, discard: false });
    expect(open.parts.lockedParts("plate2")).toEqual([]);
    expect(open.parts.lockedParts("plate3")).toEqual([]);
    expect(open.parts.setPartLock("plate2", [part], true)).toBe(true);
    expect(open.history.discard).toBe(true);
    expect(open.stageDiscard()?.()).toBe(true);
    expect(open.parts.lockedParts("plate2")).toEqual([]);
    expect(open.parts.setPartLock("plate2", [part], true)).toBe(false);
  } finally {
    open.close();
  }
});

test("a snapshot cannot be assembled from a different document's original file", async () => {
  const reader = new ModelReader(new BrowserRuntime({ installed: [] }).openWork);
  const open = reader.open("plates.3mf", await project());
  try {
    await open.opened;
    const captured = open.editableSnapshot();
    if (!captured) throw new Error("No editable snapshot");
    const substituted = { ...captured, file: new NativeBlob(["different original"]) };
    expect(() => reader.reopen(substituted)).toThrow("Invalid Slicer snapshot");
    expect(reader.current).toBe(open);
    expect(open.shown.status).toBe("ready");
  } finally {
    reader.cancel();
  }
});

test("moving an occurrence refuses both original snapshots even after reordering plates", async () => {
  const open = await session();
  try {
    open.plans.edit("plate1", edits);
    open.plans.select("plate1", b);
    const part = (await open.items("plate2", 0))?.[0]?.ref;
    if (!part) throw new Error("Missing occurrence");
    expect(open.parts.beginMove("plate2", part)?.("plate1")?.apply()).toBe("plate1");
    expect(open.command({ type: "reorder-plate", plate: "plate2", index: 0 })).toBe(true);
    const refused = { status: "refused", reason: "geometry" } as const;
    expect(await open.plans.prepare("plate2", adapter(a))).toEqual(refused);
    expect(await open.plans.prepare("plate1", adapter(b))).toEqual(refused);
    expect(open.command({ type: "undo" })).toBe(true);
    expect(open.command({ type: "undo" })).toBe(true);
    const restored = await open.plans.prepare("plate2", adapter(a));
    expect(restored).toMatchObject({ status: "ready", checked: { objects: expectedPlate() } });
  } finally {
    open.close();
  }
});

test("model part edits only accept issued occurrences and affect both worker projections", async () => {
  const open = new OpenModel("plates.3mf", await project(), () => new ModelPort());
  try {
    await open.opened;
    const source = "plate2";
    const destination = "plate1";
    const refs = await open.items(source, 0);
    const part = refs?.[0]?.ref;
    if (!part) throw new Error("No editable part");
    expect(open.parts.beginMove(source, { ...part })).toBeUndefined();
    const stage = open.parts.beginMove(source, part);
    expect(stage?.("plate4")).toBeUndefined();
    expect(stage?.(destination)?.apply()).toBe(destination);
    expect((await open.items(source, 0))?.map(({ ref }) => ref)).not.toContainEqual(part);
    const moved = (await open.items(destination, 0))?.find(({ ref }) => ref?.index === part.index);
    if (!moved?.ref) throw new Error("Moved occurrence is missing");
    expect(moved.ref).toEqual(part);
    expect(await open.preparePlate(destination)).toEqual({ status: "unsupported" });
    expect(open.parts.edit({ type: "remove-part", from: destination, part: moved.ref })).toBe(true);
    expect((await open.items(destination, 0))?.map(({ ref }) => ref)).not.toContainEqual(part);
    expect(open.command({ type: "undo" })).toBe(true);
    expect((await open.items(destination, 0))?.map(({ ref }) => ref)).toContainEqual(part);
    expect(open.command({ type: "undo" })).toBe(true);
    expect((await open.items(source, 0))?.map(({ ref }) => ref)).toContainEqual(part);
  } finally {
    open.close();
  }
});

test("a placed assembly keeps its modifier on the correct occurrence after a plate reorder and a refused save", async () => {
  const open = await session();
  try {
    const scene = (await open.preview("plate2"))?.result;
    if (scene?.status !== "ready" || !scene.occurrences[0]) throw new Error("Missing assembly");
    const keys = new Set([partKey(scene.occurrences[0].part)]);
    const edit = open.parts.placement.begin("plate2", scene, keys);
    expect(edit?.commit({ type: "translate", deltaMm: [6, 4, 2] })).toBe(true);
    expect(open.command({ type: "reorder-plate", plate: "plate2", index: 0 })).toBe(true);
    expect(open.plans.configure("plate2", a, settings)).toBe(true);
    const written = await open.writeEditable();
    expect(written).toMatchObject({ status: "review", canSave: false });
    expect("file" in written).toBe(false);
    const noModifier = { ...limits, features: limits.features.filter((feature) => feature !== "modifier") };
    expect(await open.plans.prepare("plate2", adapter(a, noModifier))).toEqual({
      status: "refused",
      reason: "modifier",
    });
    const prepared = await open.plans.prepare("plate2", adapter(a));
    if (prepared.status !== "ready") throw new Error(prepared.reason);
    expect(prepared.checked.overrides).toEqual(settings);
    expect(prepared.checked.objects).toMatchObject({
      id: "plate2",
      objects: [
        {
          id: "i1",
          parts: [
            { id: "i1.p0.f0", kind: "solid", transform: [0, 2, 0, 22, 1, 0, 0, 26, 0, 0, 1, 6] },
            { id: "i1.p1.f0", kind: "modifier", transform: [0, 2, 0, 16, 1, 0, 0, 24, 0, 0, 1, 6] },
          ],
        },
        {
          id: "i2",
          parts: [{}, { id: "i2.p1.f0", kind: "modifier", transform: [1, 0, 0, 60, 0, 1, 0, 20, 0, 0, 1, 0] }],
        },
      ],
    });
  } finally {
    open.close();
  }
});

test("a preview placement moves the rendered occurrence and refuses stale or foreign scenes", async () => {
  const open = new OpenModel("plates.3mf", await project(), () => new ModelPort());
  try {
    await open.opened;
    const plate = "plate2";
    const before = (await open.preview(plate))?.result;
    if (before?.status !== "ready") throw new Error("Missing original plate");
    const [part] = before.occurrences;
    if (!part) throw new Error("Missing original occurrence");
    const selected = new Set([partKey(part.part)]);
    const move = { type: "translate", deltaMm: [6, 4, 2] } as const;
    const edit = (id: "plate1" | "plate2", scene: typeof before) =>
      open.parts.placement.begin(id, scene, selected)?.commit(move) ?? false;
    expect(edit("plate1", before)).toBe(false);
    expect(edit(plate, { ...before })).toBe(false);
    expect(edit(plate, before)).toBe(true);
    expect(edit(plate, before)).toBe(false);
    expect(await open.preparePlate(plate)).toEqual({ status: "unsupported" });
    const after = (await open.preview(plate))?.result;
    if (after?.status !== "ready") throw new Error("Missing edited plate");
    const [x, y, z] = part.bounds[0];
    expect(after.occurrences[0]?.bounds[0]).toEqual([x + 6, y + 4, z + 2]);
    expect(after.bodies[part.start]?.id).toBe(before.bodies[part.start]?.id);
    expect(open.command({ type: "undo" })).toBe(true);
    expect(edit(plate, before)).toBe(false);
    expect((await open.preview(plate))?.result).toEqual(before);
  } finally {
    open.close();
  }
});

test("selecting a slicing plan does not expire a placement session on unchanged geometry", async () => {
  const open = new OpenModel("plates.3mf", await project(), () => new ModelPort());
  try {
    await open.opened;
    const id = "plate2";
    const scene = (await open.preview(id))?.result;
    if (scene?.status !== "ready" || !scene.occurrences[0]) throw new Error("Missing placement scene");
    const keys = new Set([partKey(scene.occurrences[0].part)]);
    const session = open.parts.placement.begin(id, scene, keys);
    if (!session) throw new Error("Missing placement session");
    expect(open.plans.select(id, a)).toBe(true);
    expect(session.current()).toBe(true);
    expect(open.parts.placement.begin(id, scene, keys)).toBeDefined();
    expect(session.commit({ type: "translate", deltaMm: [5, 0, 0] })).toBe(true);
    expect(open.plans.read(id)?.selection).toEqual(a);
    expect(open.command({ type: "undo" })).toBe(true);
    expect(session.current()).toBe(false);
    expect(open.parts.placement.begin(id, scene, keys)).toBeUndefined();
  } finally {
    open.close();
  }
});

test("reopening a placed assembly replays its corrections without reviving earlier undo entries", async () => {
  const runtime = new BrowserRuntime({ installed: [] });
  const reader = new ModelReader(runtime.openWork);
  const open = reader.open("plates.3mf", await project(), () => new ModelPort());
  try {
    await open.opened;
    const id = "plate2";
    const scene = (await open.preview(id))?.result;
    if (scene?.status !== "ready" || !scene.occurrences[0]) throw new Error("Missing placement scene");
    const selected = new Set([partKey(scene.occurrences[0].part)]);
    const session = open.parts.placement.begin(id, scene, selected);
    expect(session?.commit({ type: "rotate", degrees: [0, 0, 90] })).toBe(true);
    const changed = (await open.preview(id))?.result;
    const snapshot = open.editableSnapshot();
    if (!snapshot) throw new Error("Missing editable snapshot");
    const reopened = reader.reopen(snapshot, () => new ModelPort());
    await reopened.opened;
    expect((await reopened.preview(id))?.result).toEqual(changed);
    expect(reopened.history).toEqual({ undo: false, redo: false, discard: true });
    expect(await reopened.preparePlate(id)).toEqual({ status: "unsupported" });
    expect(reopened.stageDiscard()?.()).toBe(true);
    expect((await reopened.preview(id))?.result).toEqual(scene);
    expect(reopened.history).toEqual({ undo: false, redo: false, discard: false });
  } finally {
    reader.cancel();
  }
});

test("reopen replays the exact added Library source and keeps edited geometry out of old slice preparations", async () => {
  const original = new NativeBlob([
    "solid extra\nfacet normal 0 0 1\nouter loop\nvertex 30 2 3\nvertex 35 2 3\nvertex 30 8 3\nendloop\nendfacet\nendsolid extra",
  ]);
  const reads: string[] = [];
  class Original extends Response {
    override async blob() {
      return original;
    }
  }
  const runtime = new BrowserRuntime({
    installed: [{ id: "projects", apiBase: "/api/projects/" }],
    fetch: async (url) => {
      reads.push(url);
      return new Original();
    },
  });
  runtime.setSession({ epoch: 1, access: { role: "admin", profile: "maker", version: 1 } });
  const reader = new ModelReader(runtime.openWork);
  const open = reader.open("plates.3mf", await project(), () => new ModelPort());
  try {
    await open.opened;
    const staged = await open.parts.stage(
      "plate1",
      {
        runtime,
        session: runtime.session,
        saved: {
          projectId: "p",
          projectTitle: "Kit",
          fileId: "f",
          revisionId: "earlier",
          revision: 1,
          fileName: "Added.stl",
        },
      },
      new AbortController().signal,
    );
    if (!staged.accept) throw new Error(staged.status);
    expect(staged.accept()).toBe(true);
    expect(await open.preparePlate("plate1")).toEqual({ status: "unsupported" });
    open.plans.select("plate1", { ...a, slots: 1 });
    expect(await open.plans.prepare("plate1", adapter({ ...a, slots: 1 }))).toEqual({
      status: "refused",
      reason: "geometry",
    });
    const snapshot = open.editableSnapshot();
    if (!snapshot) throw new Error("Missing editable snapshot");
    const foreign = new ModelReader(new BrowserRuntime({ installed: [] }).openWork);
    expect(() => foreign.reopen(snapshot)).toThrow("Invalid Slicer snapshot");
    const reopened = reader.reopen(snapshot, () => new ModelPort());
    expect(await reopened.opened).toMatchObject({ status: "ready" });
    expect(await reopened.items("plate1", 0)).toContainEqual({
      index: 0,
      name: "Added.stl",
      printable: true,
      ref: { source: 1, plate: 1, index: 0 },
    });
    const preview = await reopened.preview("plate1");
    if (preview?.result.status !== "ready") throw new Error("Missing edited preview");
    expect(preview.result.bodies.some(({ geometry }) => geometry.points[0] === 30)).toBe(true);
    expect(reads).toEqual(["/api/projects/library/p/revisions/earlier/original"]);
    runtime.setSession(null);
    expect(reopened.shown.status).toBe("library-access");
    expect(await reopened.preview("plate1")).toBeUndefined();
  } finally {
    reader.cancel();
  }
});

test("model cancellation discards staged geometry without giving the worker a document edit", async () => {
  class Port extends ModelPort {
    readonly sent: ToWorker[] = [];
    override postMessage(message: ToWorker) {
      this.sent.push(message);
      super.postMessage(message);
    }
  }
  const port = new Port();
  const open = new OpenModel("plates.3mf", await project(), () => port);
  try {
    await open.opened;
    const cancel = new AbortController();
    const file = new File(
      [
        "solid extra\nfacet normal 0 0 1\nouter loop\nvertex 1 2 3\nvertex 5 2 3\nvertex 1 8 3\nendloop\nendfacet\nendsolid",
      ],
      "Added.stl",
    );
    const staged = await open.parts.stage("plate1", file, cancel.signal);
    if (!staged.accept) throw new Error(staged.status);
    cancel.abort();
    expect(staged.accept()).toBe(false);
    expect(port.sent).toContainEqual({ type: "discard-parts", id: 2, source: 1 });
    expect(open.history.undo).toBe(false);
    expect((await open.items("plate1", 0))?.map(({ ref }) => ref?.source)).not.toContain(1);
  } finally {
    open.close();
  }
});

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
    open.plans.select("plate2", a);
    open.plans.edit("plate2", edits);
    const result = await open.plans.prepare("plate2", adapter(a));
    if (result.status !== "ready") throw new Error(result.reason);
    expect(result.source).toEqual(saved);
    const snapshot = open.editableSnapshot();
    if (!snapshot) throw new Error("No editable snapshot");
    const other = new ModelReader(new BrowserRuntime({ installed: [] }).openWork);
    expect(() => other.reopen(snapshot)).toThrow("Invalid Slicer snapshot");
    runtime.setSession(null);
    expect(open.shown.status).toBe("library-access");
    expect(result.current()).toBe(false);
    expect(open.plans.read("plate2")).toBeUndefined();
    expect(open.editableSnapshot()).toBeUndefined();
    const refused = reader.reopen(snapshot);
    expect(await refused.opened).toEqual({ status: "library-access" });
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
    open.plans.select("plate1", target);
    const result = await open.plans.prepare("plate1", adapter(target));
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
    expect(await open.plans.prepare("plate1", adapter(target, { ...limits, maxInputBytes: 35 }))).toEqual({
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
    open.plans.configure("plate2", a, settings);
    const caps = { ...limits, features: limits.features.filter((name) => name !== feature) };
    expect(await open.plans.prepare("plate2", adapter(a, caps))).toEqual({ status: "refused", reason: feature });
    expect(open.plans.read("plate2")).toEqual({ selection: a, overrides: settings, edits, revision: 3 });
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
    expect(await open.plans.prepare("plate2", adapter(a))).toEqual({ status: "refused", reason });
    expect(await open.items("plate2", 0)).toMatchObject([{ index: 1 }, { index: 2 }]);
  } finally {
    open.close();
  }
});

test("without volume metadata both leaves stay solid in the same object", async () => {
  const open = await session("", "");
  try {
    const result = await open.plans.prepare("plate2", adapter(a));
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
    const result = await open.plans.prepare("plate2", adapter(a));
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
    expect(await open.plans.prepare("plate2", adapter(a))).toEqual({ status: "refused", reason: "source-settings" });
    expect(open.plans.read("plate2")?.edits).toEqual(edits);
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
    const pending = plans.prepare("plate2", {
      ...adapter(a),
      async validate(_: Input, __: Overrides, signal: AbortSignal) {
        started.resolve(signal);
        await delayed.promise;
        return { status: "ready", checked: 1 };
      },
    });
    const signal = await started.promise;
    plans.select("plate2", b);
    plans.select("plate2", a);
    delayed.resolve();
    expect(signal.aborted).toBe(true);
    expect(await pending).toEqual({ status: "refused", reason: "stale" });
    const result = await plans.prepare("plate2", adapter(a));
    if (result.status !== "ready") throw new Error(result.reason);
    open.close();
    expect(result.current()).toBe(false);
    expect(plans.select("plate2", b)).toBe(false);
  } finally {
    delayed.resolve();
    open.close();
  }
});

test("invalid edits, foreign scopes, missing pins and validation failures cannot silently select defaults", async () => {
  const open = await session();
  const { plans } = open;
  try {
    expect(plans.select("plate2", { ...a, slots: 0 })).toBe(false);
    expect(plans.edit("plate2", { ...edits, layerHeights: [...edits.layerHeights, { z: 4, height: 0.1 }] })).toBe(
      false,
    );
    expect(plans.edit("plate2", { ...edits, layerHeights: [{ z: 0, height: NaN }] })).toBe(false);
    expect(plans.edit("plate2", { ...edits, materials: [-1] })).toBe(false);
    expect(plans.read("plate2")?.revision).toBe(2);
    expect(await plans.prepare("plate2", adapter({ ...a, key: "other-build" }))).toEqual({
      status: "refused",
      reason: "selection",
    });
    expect(await plans.prepare("plate2", adapter(a, { ...limits, maxInputBytes: 71 }))).toEqual({
      status: "refused",
      reason: "too-large",
    });
    expect(await plans.prepare("plate2", adapter(a, { ...limits, tools: 1 }))).toEqual({
      status: "refused",
      reason: "material",
    });
    plans.configure("plate2", a, { ...settings, local: { i0: { walls: 2 } } });
    expect(await plans.prepare("plate2", adapter(a))).toEqual({ status: "refused", reason: "localSettings" });
    plans.configure("plate2", a, settings);
    const incompatible = await plans.prepare("plate2", {
      ...adapter(a),
      async validate() {
        return { status: "refused", reason: "settings", at: "i1.walls" };
      },
    });
    expect(incompatible).toEqual({ status: "refused", reason: "settings", at: "i1.walls" });
    expect(
      await plans.prepare("plate2", {
        ...adapter(a),
        async validate() {
          throw new Error("catalog unavailable");
        },
      }),
    ).toEqual({ status: "refused", reason: "unavailable" });
    expect(await plans.prepare("plate2", adapter(a))).toMatchObject({
      status: "ready",
      checked: { overrides: settings },
    });
    plans.select("plate2", { ...a, slots: 1 });
    expect(await plans.prepare("plate2", adapter({ ...a, slots: 1 }))).toEqual({
      status: "refused",
      reason: "material",
    });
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
    plans.configure("plate2", a, saved);
    expect(await plans.prepare("plate2", adapter(a))).toEqual({ status: "refused", reason: "settings", at });
    plans.select("plate2", b);
    expect(await plans.prepare("plate2", adapter(b))).toMatchObject({
      status: "ready",
      checked: { overrides: { distributionId: "beta" } },
    });
    plans.select("plate2", a);
    expect(plans.read("plate2")?.overrides).toEqual(saved);
  } finally {
    open.close();
  }
});
