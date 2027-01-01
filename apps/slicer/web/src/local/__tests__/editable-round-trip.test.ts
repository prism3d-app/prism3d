import { afterEach, expect, test } from "bun:test";
import { isRecord } from "@prism3d/shared/cad/shape";
import { BrowserRuntime, type BrowserSliceGrant } from "@prism3d/shared/runtime";
import type { EngineDescription } from "@prism3d/slicer-sdk/protocol";
import type { EngineChoices } from "../../availability/preferences";
import { readPlates } from "../../import/plates";
import { mesh, plateProject } from "../../open/__tests__/plate-project";
import type { EditorPlateId } from "../../open/editor-document";
import { ModelReader } from "../../open/model-reader";
import type { OpenModel } from "../../open/open-model";
import { partKey } from "../../open/part-placements";
import { reviewProcess } from "../../settings/process";
import { localJobsFor } from "../jobs";
import { describeLocal } from "../plate";
import { registry, restoreRegistry } from "./bun-registry";
import { available, catalog, description } from "./metadata";
import { fixture } from "./signed";

afterEach(restoreRegistry);

const revision = { projectId: "kit", fileId: "model", revisionId: "earlier" };
const saved = { ...revision, projectTitle: "Kit", fileName: "kit.3mf", revision: 3 };
const edits = {
  materials: [1, 0],
  layerHeights: [
    { z: 0, height: 0.2 },
    { z: 4, height: 0.1 },
  ],
};
const alpha = {
  distributionId: "one",
  machine: { cooling: true },
  process: { walls: 1 },
  filaments: [{ heat: 200 }, { heat: 210 }],
  local: { i1: { walls: 3 }, "i1.p1.f0": { walls: 4 } },
};
const beta = {
  distributionId: "two",
  machine: {},
  process: { walls: 4 },
  filaments: [{ heat: 215 }, {}],
  local: { i2: { walls: 1 } },
};

const { profiles } = description.selection;
const engine: EngineDescription = {
  ...description,
  selection: {
    ...description.selection,
    profiles: { ...profiles, filaments: [...profiles.filaments, ...profiles.filaments] },
  },
  settings: [
    { scope: "process", key: "walls", type: "number", min: 1, max: 8, unit: "count" },
    { scope: "machine", key: "cooling", type: "boolean" },
    { scope: "filament", key: "heat", type: "number", min: 150, max: 250, unit: "C" },
  ],
  tools: 2,
  features: ["paint", "multiMaterial", "layerHeights", "localSettings"],
};

async function libraryFile() {
  const assembly = `<object id="7"><components>
    <component objectid="1" transform="1 0 0 0 1 0 0 0 1 2 3 0"/>
    <component objectid="1"/></components></object>`;
  const file = await plateProject(mesh(1, 'paint_color="8"') + assembly, "");
  // The real model worker needs a transferable Blob, not Happy DOM's response body.
  class Original extends Response {
    override async blob() {
      return file;
    }
  }
  return new Original();
}

async function host(second = engine) {
  const one = fixture(engine, "one", 25);
  const two = fixture(second, "two", 50);
  const { channel } = registry([one, two]);
  const a = await describeLocal(one.engine);
  const b = await describeLocal(two.engine);
  if (a.status !== "ready" || b.status !== "ready") throw new Error("Invalid test package");
  const picker = available(a.selection, b.selection);
  const lifetime = new AbortController().signal;
  const requests: unknown[] = [];
  const assets: string[] = [];
  function grant(item: typeof one): BrowserSliceGrant {
    return {
      engine: item.engine,
      lifetime,
      timeoutMs: 5000,
      source(pin) {
        assets.push(pin.id);
        return {
          profiles: async () => ({ ...catalog, distributionId: item.pin.distributionId }),
          async worker() {
            const worker = channel(item, pin, lifetime, item.pin);
            const send = worker.postMessage.bind(worker);
            worker.postMessage = (message) => {
              requests.push(JSON.parse(message.control));
              send(message);
            };
            return worker;
          },
        };
      },
    };
  }
  const runtime = new BrowserRuntime({
    installed: [
      { id: "slicer", apiBase: "/api/slicer/" },
      { id: "projects", apiBase: "/api/projects/" },
    ],
    fetch: async (path, { method }) => {
      if (method === "PUT" || method === "DELETE") return new Response(null, { status: 204 });
      if (path !== "/api/projects/library/kit/revisions/earlier/original") return new Response(null, { status: 404 });
      return libraryFile();
    },
    browserSlice(_, selected) {
      if (selected.key === a.selection.key) return grant(one);
      if (selected.key === b.selection.key) return grant(two);
      return undefined;
    },
  });
  runtime.setSession({ epoch: 1, access: { role: "user", profile: "maker", version: 1, printer_ids: [] } });
  const choices: EngineChoices = {
    status: "ready",
    runtime,
    availability: () => picker,
    enabled: picker.enabled,
    setEnabled: async () => "invalid",
  };
  const reader = ModelReader.forRuntime(runtime);
  const model = reader.openLibrary(runtime, saved);
  return { reader, model, choices, a: a.selection, b: b.selection, target: a, requests, assets };
}

async function complete(model: OpenModel, choices: EngineChoices, plate: EditorPlateId) {
  const jobs = localJobsFor(model);
  await jobs.start(plate, choices);
  expect(jobs.state(plate)).toEqual({ status: "complete" });
  const result = jobs.completed(plate);
  if (!result) throw new Error("Missing slice");
  return result;
}

async function translateFirst(model: OpenModel) {
  const scene = (await model.preview("plate2"))?.result;
  if (scene?.status !== "ready" || !scene.occurrences[0]) throw new Error("Missing placement");
  const keys = new Set([partKey(scene.occurrences[0].part)]);
  const action = model.parts.placement.begin("plate2", scene, keys);
  expect(action?.commit({ type: "translate", deltaMm: [6, 4, 2] })).toBe(true);
}

async function writeAndReopen(reader: ModelReader, model: OpenModel, added = false) {
  const written = await model.writeEditable();
  if (written.status !== "ready") throw new Error(JSON.stringify(written));
  const parsed = await readPlates(written.file);
  if (parsed.status !== "ready") throw new Error(parsed.status);
  expect(parsed.editable?.origins).toEqual([{ name: "kit.3mf", revision }]);
  expect(parsed.settings.get("start_gcode")).toBe("not executable");
  const reopened = reader.open("saved.3mf", written.file);
  expect(await reopened.opened).toMatchObject({ status: "ready", format: "3mf" });
  expect(reopened.plates).toMatchObject([
    { id: "plate1", items: 1 },
    { id: "plate2", items: 2 },
    ...(added ? [{ id: "plate3", items: 0 }] : []),
  ]);
  expect(reopened.history).toEqual({ discard: false, undo: false, redo: false });
  return reopened;
}

// Both placements share the same painted triangle. Only i1 has an editor correction.
function checkDispatch(request: unknown, settings: object) {
  if (!isRecord(request)) throw new Error("Missing SDK worker input");
  expect(request["settings"]).toEqual(settings);
  const leaf = { kind: "solid", mesh: "mesh0", material: 0, paint: [{ face: 0, material: 1 }] };
  expect(request["plate"]).toEqual({
    id: "plate2",
    units: "mm",
    ...edits,
    objects: [
      {
        id: "i1",
        parts: [
          { ...leaf, id: "i1.p0.f0", transform: [0, 2, 0, 22, 1, 0, 0, 26, 0, 0, 1, 6] },
          { ...leaf, id: "i1.p1.f0", transform: [0, 2, 0, 16, 1, 0, 0, 24, 0, 0, 1, 6] },
        ],
      },
      {
        id: "i2",
        parts: [
          { ...leaf, id: "i2.p0.f0", transform: [1, 0, 0, 62, 0, 1, 0, 23, 0, 0, 1, 0] },
          { ...leaf, id: "i2.p1.f0", transform: [1, 0, 0, 60, 0, 1, 0, 20, 0, 0, 1, 0] },
        ],
      },
    ],
    meshes: [{ handle: "mesh0", bytes: 36, sha256: expect.any(String) }],
  });
}

test("A → B → editable 3MF → A restores the exact SDK recipe without reviving either result", async () => {
  const { model, reader, choices, a, b, requests } = await host();
  try {
    expect(await model.opened).toMatchObject({ status: "ready" });
    const { plans } = model;
    plans.select("plate1", b);
    plans.edit("plate1", { materials: [0, 1], layerHeights: [] });
    const sibling = await complete(model, choices, "plate1");
    expect(requests.shift()).toMatchObject({ plate: { id: "plate1", objects: [{ id: "i0" }] } });
    plans.select("plate2", a);
    plans.edit("plate2", edits);
    plans.configure("plate2", a, alpha);
    await translateFirst(model);
    const first = await complete(model, choices, "plate2");
    expect(plans.read("plate2")?.revision).toBe(4);
    expect(new Float32Array(await first.file.arrayBuffer())).toEqual(new Float32Array([0, 2, 1, 0, 0, 0, 3, 0, 0]));
    const { distributionId, ...aSettings } = alpha;
    expect(first.result.recipe.selection.distribution.id).toBe(distributionId);
    checkDispatch(requests.shift(), aSettings);
    plans.select("plate2", b);
    plans.configure("plate2", b, beta);
    const second = await complete(model, choices, "plate2");
    expect([first.current(), second.current(), sibling.current()]).toEqual([false, true, true]);
    expect(plans.read("plate2")?.revision).toBe(6);
    const { distributionId: other, ...bSettings } = beta;
    expect(second.result.recipe.selection.distribution.id).toBe(other);
    checkDispatch(requests.shift(), bSettings);
    expect(second.result.recipe.plateSha256).toBe(first.result.recipe.plateSha256);
    expect(second.result.recipe.settingsSha256).not.toBe(first.result.recipe.settingsSha256);
    expect(second.result.recipe.overridesSha256).not.toBe(first.result.recipe.overridesSha256);

    const reopened = await writeAndReopen(reader, model);
    expect([second.current(), sibling.current()]).toEqual([false, false]);
    expect(localJobsFor(reopened).state("plate2")).toEqual({ status: "idle" });
    expect(reopened.plans.read("plate2")).toEqual({ revision: 0, selection: b, edits, overrides: beta });
    const restored = await complete(reopened, choices, "plate2");
    expect(restored.result.recipe).toEqual(second.result.recipe);
    const otherPlate = await complete(reopened, choices, "plate1");
    expect(otherPlate.result.recipe).toEqual(sibling.result.recipe);
    reopened.plans.select("plate2", a);
    expect(reopened.plans.read("plate2")).toEqual({ revision: 1, selection: a, edits, overrides: alpha });
    const back = await complete(reopened, choices, "plate2");
    expect(back.result.recipe).toEqual(first.result.recipe);
    checkDispatch(requests.at(-1), aSettings);
    expect([first.current(), restored.current(), back.current(), otherPlate.current()]).toEqual([
      false,
      false,
      true,
      true,
    ]);
    expect(await reopened.preparePlate("plate2")).toEqual({ status: "unsupported" });
    reopened.plans.edit("plate2", { ...edits, materials: [0, 1] });
    expect([back.current(), otherPlate.current()]).toEqual([false, true]);
  } finally {
    reader.cancel();
  }
});

test("a saved selection without paint support refuses before asset access and preserves the painted edit for A", async () => {
  const { model, reader, choices, a, b, requests, assets } = await host({
    ...engine,
    features: ["multiMaterial", "layerHeights", "localSettings"],
  });
  try {
    await model.opened;
    model.plans.edit("plate2", edits);
    model.plans.select("plate2", a);
    model.plans.configure("plate2", a, alpha);
    await translateFirst(model);
    model.plans.select("plate2", b);
    model.plans.configure("plate2", b, beta);
    const before = localJobsFor(model);
    await before.start("plate2", choices);
    expect(before.state("plate2")).toEqual({ status: "refused", reason: "paint" });
    const reopened = await writeAndReopen(reader, model);
    const jobs = localJobsFor(reopened);
    await jobs.start("plate2", choices);
    expect(jobs.state("plate2")).toEqual({ status: "refused", reason: "paint" });
    expect(assets).toEqual([]);
    expect(reopened.plans.read("plate2")).toEqual({ revision: 0, selection: b, edits, overrides: beta });
    reopened.plans.select("plate2", a);
    const recovered = await complete(reopened, choices, "plate2");
    const { distributionId, ...settings } = alpha;
    expect(recovered.result.recipe.selection.distribution.id).toBe(distributionId);
    checkDispatch(requests.shift(), settings);
  } finally {
    reader.cancel();
  }
});

test("Global is stored once; only inheriting plates change after reopen, reset and SDK dispatch", async () => {
  const { reader, model, choices, a, b, target, requests } = await host();
  const global = { plate: "plate1", scope: "global", target, key: "walls" } as const;
  const plate = { ...global, scope: "plate" } as const;
  const local = { i1: { walls: 4 } };
  try {
    await model.opened;
    const { plans } = model;
    for (const id of ["plate1", "plate2"] as const) {
      plans.select(id, a);
      plans.edit(id, edits);
    }
    expect(plans.configure("plate2", a, { ...alpha, process: {}, local })).toBe(true);
    await complete(model, choices, "plate2");
    expect(requests.pop()).toMatchObject({ settings: { process: { walls: 2 }, local } });
    expect(plans.stageProcess({ ...global, value: 3 })?.()).toBe(true);
    expect(plans.stageProcess({ ...plate, value: 5 })?.()).toBe(true);
    expect(model.command({ type: "insert-plate", index: 2 })).toBe(true);
    expect(plans.select("plate3", a)).toBe(true);
    expect(plans.process("plate3")).toEqual({ global: { walls: 3 }, plate: {} });
    const reopened = await writeAndReopen(reader, model, true);
    const restored = reopened.plans;
    expect(restored.process("plate1")).toEqual({ global: { walls: 3 }, plate: { walls: 5 } });
    expect(restored.read("plate2")?.overrides).toEqual({ ...alpha, process: {}, local });
    const first = await complete(reopened, choices, "plate1");
    expect(requests.pop()).toMatchObject({ settings: { process: { walls: 5 } } });
    const second = await complete(reopened, choices, "plate2");
    expect(requests.pop()).toMatchObject({ settings: { process: { walls: 3 }, local } });

    expect(restored.stageProcess({ ...global, value: 6 })?.()).toBe(true);
    expect([first.current(), second.current()]).toEqual([true, false]);
    expect(restored.process("plate3")).toEqual({ global: { walls: 6 }, plate: {} });
    await complete(reopened, choices, "plate2");
    expect(requests.pop()).toMatchObject({ settings: { process: { walls: 6 }, local } });
    expect(restored.stageProcess({ ...plate, value: null })?.()).toBe(true);
    expect(first.current()).toBe(false);
    expect(restored.stageProcess({ ...global, value: 7 })?.()).toBe(true);
    await complete(reopened, choices, "plate1");
    expect(requests.pop()).toMatchObject({ settings: { process: { walls: 7 } } });

    restored.select("plate1", b);
    await complete(reopened, choices, "plate1");
    expect(requests.pop()).toMatchObject({ settings: { process: { walls: 2 } } });
    restored.select("plate1", a);
    expect(restored.process("plate1")).toEqual({ global: { walls: 7 }, plate: {} });
    expect(restored.stageProcess({ ...global, value: null })?.()).toBe(true);
    await complete(reopened, choices, "plate1");
    expect(requests.pop()).toMatchObject({ settings: { process: { walls: 2 } } });
  } finally {
    reader.cancel();
  }
});

test("stored Global changes cannot extend the SDK's allowlist or bypass profile validation", async () => {
  const { reader, model, choices, a, assets, requests } = await host();
  try {
    await model.opened;
    model.plans.select("plate1", a);
    model.plans.edit("plate1", edits);
    // Simulate an inert, well-formed document whose rules don't match the host's actual description.
    const target = {
      selection: a,
      settings: ["walls", "unknown"].map((key) => ({
        scope: "process" as const,
        key,
        type: "number" as const,
        min: 1,
        max: 30,
        unit: "count",
      })),
    };
    const edit = { target, scope: "global", plate: "plate1" } as const;
    expect(model.plans.stageProcess({ ...edit, key: "walls", value: 20 })?.()).toBe(true);
    expect(model.plans.stageProcess({ ...edit, key: "unknown", value: 3 })?.()).toBe(true);
    const reopened = await writeAndReopen(reader, model);
    const jobs = localJobsFor(reopened);
    await jobs.start("plate1", choices);
    expect(jobs.state("plate1")).toMatchObject({ status: "refused", reason: "settings", at: "process.unknown" });
    expect(assets).toEqual([]);
    expect(reopened.plans.stageProcess({ ...edit, key: "unknown", value: null })?.()).toBe(true);
    await jobs.start("plate1", choices);
    expect(jobs.state("plate1")).toMatchObject({ status: "refused", reason: "settings", at: "process.walls" });
    expect(requests).toEqual([]);
    expect(reopened.plans.stageProcess({ ...edit, key: "walls", value: null })?.()).toBe(true);
    await complete(reopened, choices, "plate1");
    expect(requests.pop()).toMatchObject({ settings: { process: { walls: 2 } } });
  } finally {
    reader.cancel();
  }
});

test("an occurrence edit changes only its plate's SDK input and preserves the region and inactive plan on reopen", async () => {
  const { reader, model, choices, a, b, requests } = await host();
  const fields = [
    { scope: "process", key: "walls", unit: "count", meaning: "wall-loops", role: "shell", local: true },
  ] as const;
  try {
    await model.opened;
    const { plans } = model;
    plans.select("plate2", b);
    plans.configure("plate2", b, beta);
    for (const plate of ["plate1", "plate2"] as const) {
      plans.select(plate, a);
      plans.edit(plate, edits);
    }
    plans.configure("plate2", a, alpha);
    const other = await complete(model, choices, "plate1");
    const before = await complete(model, choices, "plate2");
    const ref = (await model.items("plate2", 0))?.[0]?.ref;
    const review = await reviewProcess(model, "plate2", choices, model.signal, { selection: a, fields });
    if (!ref || review.status !== "ready") throw new Error("Missing reviewed occurrence");
    const part = review.part(ref);
    if (part.status !== "ready") throw new Error(part.reason);
    expect(await part.change("walls", 9)).toMatchObject({ reason: "invalid" });
    expect([other.current(), before.current()]).toEqual([true, true]);
    expect(await part.change("walls", 5)).toEqual({ status: "changed" });
    expect([other.current(), before.current()]).toEqual([true, false]);
    const after = await complete(model, choices, "plate2");
    const { distributionId, ...settings } = alpha;
    const expected = { ...settings, local: { i1: { walls: 5 }, "i1.p1.f0": { walls: 4 } } };
    expect(after.result.recipe.selection.distribution.id).toBe(distributionId);
    expect(after.result.recipe.settingsSha256).not.toBe(before.result.recipe.settingsSha256);
    expect(after.result.recipe.plateSha256).toBe(before.result.recipe.plateSha256);
    expect(requests.at(-1)).toMatchObject({ settings: expected });
    const reopened = await writeAndReopen(reader, model);
    const restored = await complete(reopened, choices, "plate2");
    expect(restored.result.recipe).toEqual(after.result.recipe);
    expect(requests.at(-1)).toMatchObject({ settings: expected });
    reopened.plans.select("plate2", b);
    expect(reopened.plans.read("plate2")?.overrides).toEqual(beta);
  } finally {
    reader.cancel();
  }
});
