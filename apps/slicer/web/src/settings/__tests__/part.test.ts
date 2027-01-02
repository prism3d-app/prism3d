import { afterEach, beforeEach, expect, test } from "bun:test";
import { Blob as NativeBlob } from "node:buffer";
import type { EngineDescription } from "@prism3d/slicer-sdk/protocol";
import { testHost } from "../../local/__tests__/jobs-fixture";
import { description, job } from "../../local/__tests__/metadata";
import { describeLocal } from "../../local/plate";
import { mesh, plateProject } from "../../open/__tests__/plate-project";
import type { EditorPlateId } from "../../open/editor-document";
import { OpenModel } from "../../open/open-model";
import type { PartRef } from "../../open/part-membership";
import type { Binding } from "../intent";
import { reviewProcess } from "../process";

const models: OpenModel[] = [];
const original = globalThis.Blob;
// The real model worker needs transferable Blobs.
beforeEach(() => {
  Object.assign(globalThis, { Blob: NativeBlob });
});
afterEach(() => {
  for (const model of models.splice(0)) model.close();
  Object.assign(globalThis, { Blob: original });
});

const engine: EngineDescription = {
  ...description,
  maxInputBytes: 4096,
  features: ["localSettings", "modifier"],
  settings: [
    { scope: "process", key: "walls", type: "number", unit: "count", min: 1, max: 8 },
    { scope: "process", key: "supports", type: "boolean", default: false },
    { scope: "process", key: "density", type: "number", unit: "%", min: 0, max: 100 },
    {
      scope: "process",
      key: "style",
      type: "choice",
      choices: ["tree", "normal"],
      requires: { key: "supports", equals: true },
    },
  ],
};
const site = { scope: "process" } as const;
const field = { meaning: "wall-loops", role: "shell" };
const binding: Binding = { ...site, ...field, key: "walls", unit: "count", local: true };
const walls = { site, field };
const changed = { status: "changed" } as const;
const stale = { status: "refused", reason: "stale" } as const;
const empty = { distributionId: "one", machine: {}, process: {}, filaments: [{}], local: {} };
const collars = async () => new OpenModel("collars.3mf", await plateProject(mesh(7, ""), ""));

async function setup(model: OpenModel, plate: EditorPlateId = "plate2", build = engine) {
  models.push(model);
  const opened = await model.opened;
  if (opened?.status !== "ready") throw new Error(opened?.status);
  const target = await describeLocal(build);
  if (target.status !== "ready") throw new Error(target.reason);
  const { selection } = target;
  const host = { ...job(selection), engine: build };
  const choices = testHost(model, host);
  if (!model.plans.read(plate)?.selection) model.plans.select(plate, selection);
  async function review(fields: readonly Binding[] = [binding]) {
    const result = await reviewProcess(model, plate, choices, model.signal, { selection, fields });
    if (result.status !== "ready") throw new Error(result.reason);
    return result;
  }
  const rows = await model.items(plate, 0);
  function ref(index: number) {
    const part = rows?.[index]?.ref;
    if (!part) throw new Error("Missing occurrence");
    return part;
  }
  return { model, selection, review, ref, host };
}

type Review = Extract<Awaited<ReturnType<typeof reviewProcess>>, { status: "ready" }>;

function part(review: Review, ref: PartRef) {
  const result = review.part(ref);
  if (result.status !== "ready") throw new Error(result.reason);
  return result;
}

function effective(review: Review, ref: PartRef, source: string, value: number) {
  expect(part(review, ref).resolve(walls)).toMatchObject({
    status: "ready",
    effective: { source, value: { mode: "explicit", unit: "count", value } },
  });
}

async function reopen(model: OpenModel) {
  const write = await model.writeEditable();
  const result = write.status === "review" && write.confirm ? await write.confirm() : write;
  if (result.status !== "ready" && result.status !== "converted") throw new Error(JSON.stringify(result));
  return new OpenModel("saved.3mf", result.file);
}

test("two collars inherit independently through Global, plate, occurrence, reset and reopen", async () => {
  const { model, review, ref } = await setup(await collars());
  const first = ref(0);
  const second = ref(1);
  expect(await (await review()).change("global", "walls", 2)).toEqual(changed);
  const initial = await review();
  effective(initial, first, "global", 2);
  effective(initial, second, "global", 2);
  const sibling = model.plans.untilEdited("plate1");
  const active = model.plans.untilEdited("plate2");
  expect(await part(initial, first).change("walls", 4)).toEqual(changed);
  expect(active?.aborted).toBe(true);
  expect(sibling?.aborted).toBe(false);
  expect(model.plans.read("plate2")?.overrides).toEqual({ ...empty, local: { i1: { walls: 4 } } });
  expect(model.command({ type: "undo" })).toBe(true);
  effective(await review(), first, "global", 2);
  expect(model.command({ type: "redo" })).toBe(true);
  expect(await (await review()).change("global", "walls", 3)).toEqual(changed);
  const pinned = await review();
  effective(pinned, first, "object", 4);
  effective(pinned, second, "global", 3);
  expect(await pinned.change("plate", "walls", 5)).toEqual(changed);

  const saved = await setup(await reopen(model));
  const plate = await saved.review();
  effective(plate, saved.ref(0), "object", 4);
  effective(plate, saved.ref(1), "plate", 5);
  expect(await part(plate, saved.ref(0)).change("walls", null)).toEqual(changed);
  effective(await saved.review(), saved.ref(0), "plate", 5);
  expect(saved.model.command({ type: "undo" })).toBe(true);
  effective(await saved.review(), saved.ref(0), "object", 4);
  expect(saved.model.command({ type: "redo" })).toBe(true);
  expect(await (await saved.review()).change("plate", "walls", null)).toEqual(changed);
  effective(await saved.review(), saved.ref(0), "global", 3);
  const reset = await setup(await reopen(saved.model));
  expect(await (await reset.review()).change("global", "walls", 6)).toEqual(changed);
  effective(await reset.review(), reset.ref(0), "global", 6);
  effective(await reset.review(), reset.ref(1), "global", 6);
  expect(reset.model.plans.read("plate2")?.overrides).toEqual(empty);
});

test("STEP edits only one body in the source group and rebinds it to the new 3MF object, not a region", async () => {
  const file = Bun.file(new URL("../../open/__tests__/fixtures/step/assembly.step", import.meta.url));
  const model = new OpenModel("assembly.step", new NativeBlob([await file.arrayBuffer()]));
  const { review, ref } = await setup(model, "plate1");
  expect(await part(await review(), ref(1)).change("walls", 4)).toEqual(changed);
  const checked = await review();
  effective(checked, ref(0), "profile", 2);
  effective(checked, ref(1), "part", 4);
  expect(model.plans.read("plate1")?.overrides?.local).toEqual({ "i0.p1.f0": { walls: 4 } });
  const saved = await setup(await reopen(model), "plate1");
  expect(saved.model.plans.read("plate1")?.overrides?.local).toEqual({ i1: { walls: 4 } });
  const restored = await saved.review();
  effective(restored, saved.ref(1), "object", 4);
  expect(await part(restored, saved.ref(1)).change("walls", null)).toEqual(changed);
  expect(await (await saved.review()).change("plate", "walls", 5)).toEqual(changed);
  effective(await saved.review(), saved.ref(1), "plate", 5);
  effective(await saved.review(), saved.ref(0), "plate", 5);
});

test("3MF modifier and unrelated native values survive editing, resetting and switching selections", async () => {
  const assembly = `<object id="7"><components><component objectid="1"/><component objectid="2"/></components></object>`;
  const table = `<object id="7"><part id="1" subtype="normal_part"/><part id="2" subtype="modifier_part"/></object>`;
  const file = await plateProject(mesh(1, "") + mesh(2, "") + assembly, table);
  const { model, selection, review, ref } = await setup(new OpenModel("kit.3mf", file));
  const { plans } = model;
  const other = { ...selection, key: "inactive" };
  const inactive = { ...empty, local: { i1: { native_walls: 7 } } };
  plans.select("plate2", other);
  plans.configure("plate2", other, inactive);
  plans.select("plate2", selection);
  const region = { "i1.p1.f0": { walls: 6 }, i2: { walls: 3 } };
  plans.configure("plate2", selection, { ...empty, local: { ...region, i1: { supports: true, walls: 4 } } });
  const checked = await review();
  const first = part(checked, ref(0));
  effective(checked, ref(0), "object", 4);
  expect(first.hasRegionOverride("walls")).toBe(true);
  expect(first.hasRegionOverride("supports")).toBe(false);
  expect(part(checked, ref(1)).hasRegionOverride("walls")).toBe(false);
  expect(await first.change("walls", 5)).toEqual(changed);
  expect(plans.read("plate2")?.overrides?.local).toEqual({ ...region, i1: { supports: true, walls: 5 } });
  expect(await part(await review(), ref(0)).change("walls", null)).toEqual(changed);
  const reset = await review();
  effective(reset, ref(0), "profile", 2);
  expect(part(reset, ref(0)).hasRegionOverride("walls")).toBe(true);
  expect(plans.read("plate2")?.overrides?.local).toEqual({ ...region, i1: { supports: true } });
  plans.select("plate2", other);
  expect(plans.read("plate2")?.overrides).toEqual(inactive);
});

test("only verified local process fields can propose native values; units, ranges and dependencies still apply", async () => {
  const { model, review, ref } = await setup(await collars());
  const supports: Binding = { ...binding, key: "supports", unit: null, meaning: "supports" };
  const style: Binding = { ...supports, key: "style", meaning: "style" };
  const density: Binding = { ...site, ...field, key: "density", unit: "%", relativeTo: "layer-height" };
  const checked = await review([binding, supports, style, density]);
  const first = part(checked, ref(0));
  expect(first.fields.map(({ rule }) => rule.key)).toEqual(["walls", "supports", "style"]);
  const proposed = { mode: "explicit", unit: "count", value: 4 } as const;
  const query = { site, field: { native: "walls" }, proposed };
  expect(first.resolve(query)).toMatchObject({ status: "ready", proposed: { key: "walls", value: 4 } });
  expect(first.resolve({ ...query, proposed: { ...proposed, unit: "mm" } })).toMatchObject({ reason: "mode" });
  expect(first.resolve({ ...query, site: { scope: "local", id: "i2" } })).toMatchObject({ reason: "scope" });
  expect(first.resolve({ ...query, proposed: { ...proposed, value: 10 } })).toMatchObject({ reason: "invalid" });
  const stamp = model.editStamp;
  for (const value of [0, 9, "4", Number.NaN, null]) {
    expect(await first.change("walls", value)).toMatchObject({ reason: "invalid" });
  }
  expect(await first.change("density", 50)).toMatchObject({ reason: "scope" });
  expect(await first.change("unknown", null)).toMatchObject({ reason: "unsupported" });
  expect(await first.change("style", "normal")).toMatchObject({ reason: "dependency" });
  expect(model.editStamp).toBe(stamp);
  expect(await first.change("supports", true)).toEqual(changed);
  const local = async () => part(await review([binding, supports, style]), ref(0));
  expect(await (await local()).change("style", "tree")).toEqual(changed);
  const before = model.editStamp;
  expect(await (await local()).change("supports", false)).toMatchObject({ reason: "settings" });
  expect(model.editStamp).toBe(before);
  expect(model.plans.read("plate2")?.overrides?.local).toEqual({ i1: { supports: true, style: "tree" } });
});

test("missing, duplicate and mismatched bindings or an engine without localSettings refuse before editing", async () => {
  const { model, review, ref } = await setup(await collars());
  const stamp = model.editStamp;
  for (const fields of [[], [binding, binding], [{ ...binding, unit: "mm" }]]) {
    expect((await review(fields)).part(ref(0))).toEqual({ status: "refused", reason: "unsupported" });
  }
  expect(model.editStamp).toBe(stamp);
  const noLocal = await setup(await collars(), "plate2", { ...engine, features: [] });
  expect((await noLocal.review()).part(noLocal.ref(0))).toEqual({ status: "refused", reason: "localSettings" });
  expect(noLocal.model.plans.read("plate2")?.overrides).toEqual(empty);
});

test("unissued, other-plate, non-printable and removed occurrences never fall back to a sibling", async () => {
  const file = await plateProject(mesh(7, ""), "", {
    "3D/a.model": `<model xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">
      <resources>${mesh(7, "")}</resources><build><item objectid="7"/>
      <item objectid="7" transform="1 0 0 0 1 0 0 0 1 250 20 0"/><item objectid="7" printable="0"/></build></model>`,
  });
  const { model, review, ref } = await setup(new OpenModel("hidden.3mf", file));
  const checked = await review();
  const other = (await model.items("plate1", 0))?.[0]?.ref;
  if (!other) throw new Error("No other plate");
  for (const invalid of [other, ref(1), { ...ref(0) }, { ...ref(0), copy: 1 }]) {
    expect(checked.part(invalid)).toEqual({ status: "refused", reason: "scope" });
  }
  const scene = (await model.preview("plate2"))?.result;
  if (scene?.status !== "ready" || !scene.occurrences[0]) throw new Error("Missing preview");
  const current = part(checked, scene.occurrences[0].part);
  expect(model.parts.edit({ type: "remove-part", from: "plate2", part: ref(0) })).toBe(true);
  expect(checked.part(ref(0))).toEqual(stale);
  expect(current.resolve(walls)).toMatchObject(stale);
  expect(await current.change("walls", 5)).toEqual(stale);
  expect(model.plans.read("plate2")?.overrides).toEqual(empty);
});

test("a shared plain-input override cannot be silently replaced with a body edit", async () => {
  const stl = new NativeBlob([
    "solid bracket\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid",
  ]);
  const { model, review, ref, selection } = await setup(new OpenModel("bracket.stl", stl), "plate1");
  const local = { i0: { walls: 3 }, "i0.p0.f0": { walls: 4 } };
  model.plans.configure("plate1", selection, { ...empty, local });
  expect((await review()).part(ref(0))).toEqual({ status: "refused", reason: "source-settings" });
  expect(model.plans.read("plate1")?.overrides?.local).toEqual(local);
  expect((await setup(await reopen(model), "plate1")).model.plans.read("plate1")?.overrides?.local).toEqual(local);
});

test("resetting the last local value requires the engine to still support local settings", async () => {
  const { model, host, review, ref } = await setup(await collars());
  expect(await part(await review(), ref(0)).change("walls", 4)).toEqual(changed);
  const active = part(await review(), ref(0));
  const stamp = model.editStamp;
  host.engine = { ...engine, features: [] };
  expect(await active.change("walls", null)).toMatchObject({ reason: "localSettings" });
  expect(model.editStamp).toBe(stamp);
  expect(model.plans.read("plate2")?.overrides?.local).toEqual({ i1: { walls: 4 } });
  host.engine = engine;
  expect(await active.change("walls", null)).toEqual(changed);
  effective(await review(), ref(0), "profile", 2);
});
