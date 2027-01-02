import { expect, test } from "bun:test";
import type { OpenModel } from "../../open/open-model";
import { a1, useGeneric } from "../../profiles/__tests__/generic";
import { reviewDraft } from "../draft-process";
import { profileFixtures, setup } from "./profile-fixture";

profileFixtures();

const walls = { site: { scope: "process" }, field: { native: "walls" } } as const;
const style = { site: { scope: "process" }, field: { meaning: "supports", role: "style" } } as const;
const changed = { status: "changed" } as const;
const dependency = { status: "refused", reason: "dependency" } as const;
const stale = { status: "refused", reason: "stale" } as const;

function review(model: OpenModel) {
  const draft = reviewDraft(model, "plate1");
  if (!draft) throw new Error("Expected an unpinned plate");
  return draft;
}

test("an incomplete or unsupported setup never offers settings or takes edits", async () => {
  const { model, plans } = await setup();
  expect(reviewDraft(model, "plate1")).toBeUndefined();
  expect(plans.changeDraft("plate1", "global", "walls", 2)).toBe("invalid");
  model.setPhysicalTarget({ ...a1, nozzleId: "diameter:401" });
  model.selectMaterial("pla");
  expect(reviewDraft(model, "plate1")).toBeUndefined();
  model.setPhysicalTarget(a1);
  expect(review(model).plate.resolve(walls)).toMatchObject({ effective: { source: "profile", value: { value: 2 } } });
});

test("a plate resets to Global and Global resets to the exact printer default", async () => {
  const { model, plans } = await setup();
  useGeneric(model);
  const initial = review(model);
  const base = { source: "profile", value: { mode: "explicit", value: 2, unit: "count" } };
  expect(initial.global.resolve(walls)).toMatchObject({ status: "ready", effective: base });
  expect(initial.plate.resolve({ ...walls, site: { scope: "machine" } })).toMatchObject({ reason: "scope" });
  expect(initial.plate.resolve({ ...walls, field: { native: "gcode" } })).toMatchObject({ reason: "unsupported" });
  expect(await initial.change("global", "walls", 1.5)).toEqual({ status: "refused", reason: "invalid" });
  expect(await initial.change("global", "walls", 3)).toEqual(changed);
  expect(initial.global.resolve(walls)).toMatchObject(stale);
  expect(await initial.change("plate", "walls", 4)).toEqual(stale);
  const global = { source: "global", value: { value: 3, unit: "count" } };
  expect(review(model).plate.resolve(walls)).toMatchObject({ effective: global });
  expect(await review(model).change("plate", "walls", 5)).toEqual(changed);
  expect(review(model).plate.resolve(walls)).toMatchObject({ effective: { source: "plate", value: { value: 5 } } });
  expect(review(model).global.resolve(walls)).toMatchObject({ effective: global });
  expect(await review(model).change("plate", "walls", null)).toEqual(changed);
  expect(review(model).plate.resolve(walls)).toMatchObject({ effective: global });
  expect(await review(model).change("global", "walls", null)).toEqual(changed);
  expect(review(model).plate.resolve(walls)).toMatchObject({ effective: base });
  expect(plans.read("plate1")).toMatchObject({ selection: null, overrides: null });
});

test("a part retains its own setting until reset and rejects stale edits", async () => {
  const { model, plans } = await setup();
  useGeneric(model);
  const ref = (await model.items("plate1", 0))?.[0]?.ref;
  if (!ref) throw new Error("Missing part");
  const before = review(model);
  const part = before.part(ref);
  if (part.status !== "ready") throw new Error(part.reason);
  expect(part.hasRegionOverride()).toBe(false);
  expect(part.resolve(walls)).toMatchObject({ effective: { source: "profile", value: { value: 2 } } });
  expect(await part.change("height", 0.3)).toEqual({ status: "refused", reason: "invalid" });
  expect(await part.change("walls", 4)).toEqual(changed);
  expect(before.part(ref)).toEqual({ status: "refused", reason: "scope" });
  expect(await review(model).change("plate", "walls", 3)).toEqual(changed);
  const current = review(model).part(ref);
  if (current.status !== "ready") throw new Error(current.reason);
  expect(current.resolve(walls)).toMatchObject({ effective: { source: "part", value: { value: 4 } } });
  expect(plans.draftLocal("plate1")).toEqual({ i0: { walls: 4 } });
  expect(await current.change("walls", null)).toEqual(changed);
  const reset = review(model).part(ref);
  if (reset.status !== "ready") throw new Error(reset.reason);
  expect(reset.resolve(walls)).toMatchObject({ effective: { source: "plate", value: { value: 3 } } });
});

test("changing a parent cannot silently orphan another plate’s dependent edit", async () => {
  const { model } = await setup();
  useGeneric(model);
  expect(review(model).global.resolve(style)).toMatchObject(dependency);
  expect(await review(model).change("global", "style", "Tree slim")).toEqual(dependency);
  expect(await review(model).change("global", "support", true)).toEqual(changed);
  const other = reviewDraft(model, "plate2");
  expect(await other?.change("plate", "style", "Tree slim")).toEqual(changed);
  const before = model.editStamp;
  expect(await review(model).change("global", "support", null)).toEqual(dependency);
  expect(model.editStamp).toBe(before);
  expect(await reviewDraft(model, "plate2")?.change("plate", "style", null)).toEqual(changed);
  expect(await review(model).change("global", "style", "Grid")).toEqual(changed);
  expect(await review(model).change("plate", "support", false)).toEqual(dependency);
  expect(await review(model).change("global", "style", null)).toEqual(changed);
  expect(await review(model).change("plate", "support", false)).toEqual(changed);
  expect(review(model).plate.resolve(style)).toMatchObject(dependency);
});

test("profile selection invalidates an open draft even when the same field name exists", async () => {
  const { model, plans, standard } = await setup();
  useGeneric(model);
  const before = review(model);
  expect(plans.select("plate1", standard.selection)).toBe(true);
  expect(await before.change("plate", "walls", 4)).toEqual(stale);
  expect(reviewDraft(model, "plate1")).toBeUndefined();
  expect(reviewDraft(model, "plate99")).toBeUndefined();
  expect(plans.process("plate1")).toEqual({ global: {}, plate: {} });
});
