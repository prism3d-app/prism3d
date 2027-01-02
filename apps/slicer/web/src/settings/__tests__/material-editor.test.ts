import { expect, test } from "bun:test";
import { materialHost, pyramids } from "../../local/__tests__/material-fixture";
import { projection, validEdits } from "../../open/plate-input";
import type { ProfileOffer } from "../../profiles/offers";
import { qualified, type Routing } from "../../profiles/routing";
import { type MaterialTarget, openMaterials } from "../material-editor";
import { reviewBrowser } from "../resolve";
import { profileFixtures, setup } from "./profile-fixture";

profileFixtures();
const plate = "plate1";
const slots = [
  { tools: [0], color: "#123456" },
  { tools: [0, 1], color: "#123456" },
] as const;
const supports = { enabled: "supports", body: "supportBody", contact: "supportContact" };
const routing: Routing = { slots, supports };
const defaults = { materials: [0, 1], layerHeights: [] };
const always = () => true;

async function prepared() {
  const { model, plans, multi, choices } = await setup();
  multi.engine = {
    ...multi.engine,
    settings: [
      ...multi.engine.settings,
      ...[supports.body, supports.contact].map(
        (key) =>
          ({
            scope: "process",
            type: "number",
            unit: "slot",
            min: 1,
            max: 2,
            key,
            requires: { key: "supports", equals: true },
          }) as const,
      ),
    ],
  };
  const offer: ProfileOffer = {
    selection: multi.selection,
    fields: [],
    modelId: "fixture",
    materials: [0, 1],
    native: multi.engine.selection,
    routing,
  };
  const target: MaterialTarget = { plate, choices, offer };
  plans.routes.load([offer]);
  plans.select(plate, multi.selection);
  plans.edit(plate, defaults);
  const review = () => reviewBrowser(model, plate, { location: "browser", choices }, model.signal);
  async function open() {
    const result = await openMaterials(model, target, always);
    if (!result) throw new Error("Missing material session");
    return result.editor;
  }
  return { model, plans, multi, target, review, open };
}

test("the same swatch and profile never merge slots, and routing and support choices undo together", async () => {
  const { model, plans, open } = await prepared();
  const before = plans.read(plate);
  const editor = await open();
  expect(editor.slots).toEqual([
    { ...slots[0], name: "PLA", usedBy: ["Part 1"] },
    { ...slots[1], name: "PLA", usedBy: [] },
  ]);
  expect(editor.supports).toEqual({ body: null, contact: null });
  const choices = { body: 1, contact: 0 };
  expect(await editor.save([0, 0], choices)).toBeNull();
  expect(editor.current()).toBe(false);
  expect(plans.read(plate)?.edits).toEqual({ ...defaults, materials: [0, 0], supports: choices });
  expect(plans.read("plate2")?.edits).toEqual({ materials: [0], layerHeights: [] });
  expect(await editor.save([0, 1], null)).not.toBeNull();
  model.command({ type: "undo" });
  expect(plans.read(plate)?.edits).toEqual(before?.edits);
  model.command({ type: "redo" });
  expect((await open()).supports).toEqual(choices);
  const saved = await model.writeEditable();
  if (saved.status !== "ready") throw new Error(saved.status);
  const restored = await setup(saved.file);
  expect(restored.plans.read(plate)?.edits).toEqual({ ...defaults, materials: [0, 0], supports: choices });
  expect(
    await reviewBrowser(
      restored.model,
      plate,
      { location: "browser", choices: restored.choices },
      restored.model.signal,
    ),
  ).toMatchObject({ status: "refused", reason: "material" });
});

test("only enabled support roles enter SDK validation and require their own routes", async () => {
  const { model, plans, open, review } = await prepared();
  const roles = { body: 0, contact: 1 };
  expect(await (await open()).save([0, null], roles)).toBeNull();
  const inactive = await review();
  if (inactive.status !== "ready") throw new Error(inactive.reason);
  const read = (key: string) => ({ site: { scope: "process" }, field: { native: key } }) as const;
  expect(inactive.resolve(read("supportContact"))).toMatchObject({ status: "refused", reason: "dependency" });
  const plan = plans.read(plate);
  if (!plan?.selection || !plan.overrides) throw new Error("Missing pin");
  plans.configure(plate, plan.selection, { ...plan.overrides, process: { supports: true } });
  expect(await review()).toMatchObject({ status: "refused", reason: "material" });
  expect((await open()).routes).toEqual([0, null]);
  expect(await (await open()).save([0, 1], roles)).toBeNull();
  const active = await review();
  if (active.status !== "ready") throw new Error(active.reason);
  expect(active.resolve(read("supportBody"))).toMatchObject({ effective: { value: { value: 1 } } });
  expect(active.resolve(read("supportContact"))).toMatchObject({ effective: { value: { value: 2 } } });
  expect(plans.process(plate)).toEqual({ global: {}, plate: { supports: true } });
  model.command({ type: "undo" });
  expect(await review()).toMatchObject({ status: "refused", reason: "material" });
});

test("painted faces require a route even without a part default on that slot", async () => {
  const host = await materialHost(await pyramids(1));
  const { model, selection, choices, native, right } = host;
  const offer: ProfileOffer = {
    selection,
    fields: [],
    modelId: "fixture",
    materials: defaults.materials,
    native,
    routing: { slots },
  };
  model.plans.routes.load([offer]);
  model.plans.select(plate, selection);
  model.plans.edit(plate, defaults);
  const target: MaterialTarget = { plate, offer, choices };
  const visit = async () => (await openMaterials(model, target, always))?.editor;
  const original = await visit();
  expect(original?.slots[1]?.usedBy).toHaveLength(2);
  expect(await original?.save([0, null], null)).toBeNull();
  const disconnected = await visit();
  expect(await disconnected?.assign(right, 1)).not.toBeNull();
  await host.start();
  expect(host.jobs.state(plate)).toMatchObject({ status: "refused", reason: "material" });
  expect(await disconnected?.save([0, 1], null)).toBeNull();
  const restored = await visit();
  expect(await restored?.assign(right, 1)).toBeNull();
  expect(model.plans.assigned(plate, right)).toBe(1);
  expect(await restored?.assign(right, 0)).not.toBeNull();
  const current = await visit();
  host.withdrawGrant();
  expect(await current?.assign(right, 0)).not.toBeNull();
  expect(await visit()).toBeUndefined();
  host.restoreGrant();
  expect((await host.slice()).result.recipe.selection).toEqual(native);
});

test("an incompatible route or a stale selection never commits a partial edit", async () => {
  const { model, multi, plans, target, open, review } = await prepared();
  const editor = await open();
  const stamp = model.editStamp;
  expect(await editor.save([1, 1], editor.supports)).not.toBeNull();
  expect(await editor.save([0], editor.supports)).not.toBeNull();
  expect(await editor.save([0, 1], null)).not.toBeNull();
  expect(await editor.save([0, 1], editor.supports)).toBeNull();
  expect(model.editStamp).toBe(stamp);
  expect(await openMaterials(model, target, () => false)).toBeUndefined();
  const bad = { ...target, offer: { ...target.offer, selection: { ...multi.selection, key: "other" } } };
  expect(await openMaterials(model, bad, always)).toBeUndefined();
  expect(qualified(routing, { ...multi.engine, tools: 1 })).toBe(false);
  expect(qualified(routing, { ...multi.engine, features: [] })).toBe(false);
  expect(qualified({ ...routing, supports: { ...supports, body: "unknown" } }, multi.engine)).toBe(false);
  plans.edit(plate, { ...defaults, materials: [1, 1] });
  expect(await review()).toMatchObject({ status: "refused", reason: "material" });
  expect(await (await open()).save([0, 1], editor.supports)).toBeNull();
  expect((await review()).status).toBe("ready");
});

test("switching to a fixed multi-slot tuple cannot discard a part assignment or replace a custom route", async () => {
  const { model, plans, open, target, review } = await prepared();
  const { routing: spec, ...fixed } = target.offer;
  const ref = (await model.items(plate, 0))?.[0]?.ref;
  if (!ref) throw new Error("Missing occurrence");
  expect(await (await open()).assign(ref, 1)).toBeNull();
  plans.routes.load([fixed]);
  expect(await review()).toMatchObject({ status: "refused", reason: "material" });
  expect(plans.assigned(plate, ref)).toBe(1);
  model.command({ type: "undo" });
  expect((await review()).status).toBe("ready");
  plans.edit(plate, { ...defaults, materials: [0, 0] });
  expect(await review()).toMatchObject({ status: "refused", reason: "material" });
  plans.routes.load([target.offer]);
  expect((await review()).status).toBe("ready");
});

test("invalid saved support and assignment addresses cannot become active routes", () => {
  for (const unassigned of [[1, 1], [], [2], [0.5], ["0"], null])
    expect(validEdits({ ...defaults, unassigned })).toBe(false);
  for (const value of [
    null,
    { body: -1, contact: 0 },
    { body: 0 },
    { body: 0, contact: 2 },
    { body: 0, contact: null, tool: 1 },
  ])
    expect(validEdits({ ...defaults, supports: value })).toBe(false);
  const base = { edits: defaults, local: [], limits: { tools: 2, maxInputBytes: 36, features: [] } };
  for (const assignments of [null, [], { i0: -1 }, { "i0.p1.f1": 1 }, { i1: 0.5 }])
    expect(projection({ ...base, assignments })).toBeUndefined();
});
