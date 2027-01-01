import { expect, test } from "bun:test";
import { mesh, plateProject } from "../../open/__tests__/plate-project";
import type { Input } from "../../open/plate-input";
import type { Selection } from "../../open/plate-plans";
import type { Binding } from "../intent";
import { switchProfile } from "../switch-profile";
import { profileFixtures, setup } from "./profile-fixture";

profileFixtures();

const walls: Binding = { scope: "process", meaning: "walls", role: "outer", unit: "count", key: "walls", local: true };
const bindings: readonly Binding[] = [
  walls,
  { scope: "process", meaning: "purge", role: "0-1", unit: "mm3", key: "purge01" },
  { scope: "process", meaning: "purge", role: "1-0", unit: "mm3", key: "purge10" },
];
const a = {
  global: { walls: 1 },
  plate: { walls: 2, purge01: 80, purge10: 140 },
  local: { i0: { walls: 3 }, "i0.p0.f0": { walls: 4 } },
  bindings,
};
const b = {
  global: { walls: 4 },
  plate: { walls: 3, purge01: 200, purge10: 50 },
  local: { i0: { walls: 2 }, "i0.p0.f0": { walls: 1 } },
  bindings,
};
const edits = {
  materials: [1, 0],
  layerHeights: [
    { z: 0, height: 0.2 },
    { z: 0.4, height: 0.1 },
  ],
};
const changed = { status: "changed" } as const;
const refused = (reason: string) => ({ status: "refused", reason }) as const;
type Host = Awaited<ReturnType<typeof setup>>;

function expected(selection: Selection, { plate, global, local }: typeof a) {
  const overrides = {
    distributionId: selection.distributionId,
    machine: {},
    process: plate,
    local,
    filaments: [{}, {}],
  };
  return { known: true, globalKnown: true, global, overrides };
}

async function checkPlate({ plans }: Host, { engine, selection }: Host["multi"], values: typeof a) {
  expect(plans.namespace("plate1", selection)).toEqual(expected(selection, values));
  expect(plans.read("plate1")).toMatchObject({ selection, edits });
  const { features, tools, maxInputBytes } = engine;
  const result = await plans.inspect(
    "plate1",
    {
      selection,
      settings: engine.settings,
      limits: { features, tools, maxInputBytes },
      async validate(input: Input) {
        const checked: unknown = JSON.parse(input.plate);
        return { status: "ready", checked };
      },
    },
    new AbortController().signal,
  );
  if (result.status !== "ready") throw new Error(result.reason);
  expect(result.checked).toMatchObject({
    ...edits,
    objects: [{ id: "i0", parts: [{ id: "i0.p0.f0", paint: [{ face: 0, material: 1 }] }] }],
  });
}

test("A → B → A and editable reopen preserve independent settings, directional purge, paint and layer ranges", async () => {
  const host = await setup(await plateProject(mesh(7, 'paint_color="8"'), ""));
  const { model, apply, multi, multiOther, plans } = host;
  const otherPlate = plans.read("plate2");
  const sibling = plans.untilEdited("plate2");
  expect(plans.edit("plate1", edits)).toBe(true);
  expect(await apply({ mode: "restore", selection: multi.selection, translated: a })).toEqual(changed);
  const editedA = { ...a, plate: { ...a.plate, purge01: 90 } };
  const plate = { scope: "plate", plate: "plate1" } as const;
  expect(plans.stageProcess({ ...plate, target: multi, key: "purge01", value: 90 })?.()).toBe(true);
  await checkPlate(host, multi, editedA);
  expect(await apply({ mode: "restore", selection: multiOther.selection, translated: b })).toEqual(changed);
  const editedB = { ...b, plate: { ...b.plate, purge10: 60 } };
  expect(plans.stageProcess({ ...plate, target: multiOther, key: "purge10", value: 60 })?.()).toBe(true);
  await checkPlate(host, multiOther, editedB);
  expect(plans.namespace("plate1", multi.selection)).toEqual(expected(multi.selection, editedA));
  expect(await apply({ mode: "restore", selection: multi.selection, translated: b })).toEqual(changed);
  await checkPlate(host, multi, editedA);
  expect(plans.read("plate2")).toEqual(otherPlate);
  expect(sibling?.aborted).toBe(false);
  const saved = await model.writeEditable();
  if (saved.status !== "ready") throw new Error(JSON.stringify(saved));
  const reopened = await setup(saved.file);
  await checkPlate(reopened, reopened.multi, editedA);
  expect(await reopened.apply({ mode: "restore", selection: multiOther.selection, translated: a })).toEqual(changed);
  await checkPlate(reopened, reopened.multiOther, editedB);
});

test("visiting an empty profile cannot manufacture a carry conflict with existing destination settings", async () => {
  const { plans, apply, standard, fine, other } = await setup();
  const { selection } = standard;
  expect(await apply({ mode: "restore", selection, translated: a })).toEqual(changed);
  plans.select("plate1", other.selection);
  plans.select("plate1", fine.selection);
  expect(plans.namespace("plate1", other.selection)?.known).toBe(true);
  expect(await apply({ mode: "keep", selection })).toEqual(changed);
  expect(plans.namespace("plate1", fine.selection)?.known).toBe(true);
  expect(plans.read("plate1")?.overrides).toMatchObject({ process: a.plate, local: a.local });
  expect(await apply({ mode: "restore", selection: fine.selection, translated: b })).toEqual(changed);
  expect(plans.process("plate1")).toEqual({ global: {}, plate: {} });
});

test("an empty or reset namespace survives switch and save; other plates may seed local but not Global", async () => {
  const { plans, standard, other, apply, choices, model } = await setup();
  const { selection } = standard;
  expect(plans.namespace("plate9", selection)).toBeUndefined();
  expect(plans.namespace("plate1", selection)).toMatchObject({ known: false, globalKnown: false });
  const translated = { ...a, plate: { walls: 3 }, local: {} };
  expect(await apply({ mode: "restore", selection, translated })).toEqual(changed);
  const local = { i1: { walls: 4 }, "i1.p0.f0": { walls: 2 } };
  const request = { mode: "restore", selection, translated: { ...b, local } } as const;
  const restoreSecond = () => switchProfile(model, "plate2", choices, request, model.signal);
  expect(plans.namespace("plate2", selection)).toMatchObject({ known: false, globalKnown: true, global: { walls: 1 } });
  expect(await restoreSecond()).toEqual(changed);
  expect(plans.process("plate2")).toEqual({ global: { walls: 1 }, plate: b.plate });
  expect(plans.read("plate2")?.overrides?.local).toEqual(local);
  expect(model.command({ type: "undo" })).toBe(true);
  for (const scope of ["plate", "global"] as const) {
    expect(plans.stageProcess({ plate: "plate1", scope, target: standard, key: "walls", value: null })?.()).toBe(true);
  }
  expect(await apply({ mode: "restore", selection: other.selection })).toEqual(changed);
  expect(plans.namespace("plate2", selection)).toMatchObject({ known: false, globalKnown: true, global: {} });
  expect(await restoreSecond()).toEqual(changed);
  expect(plans.process("plate2")).toEqual({ global: {}, plate: b.plate });
  expect(plans.read("plate2")?.overrides?.local).toEqual(local);
  const saved = await model.writeEditable();
  if (saved.status !== "ready") throw new Error(saved.status);
  const reopened = await setup(saved.file);
  expect(reopened.plans.namespace("plate1", selection)).toMatchObject({ known: true, global: {} });
  expect(reopened.plans.namespace("plate2", selection)?.overrides.local).toEqual(local);
  expect(await reopened.apply({ mode: "restore", selection, translated })).toEqual(changed);
  expect(reopened.plans.process("plate1")).toEqual({ global: {}, plate: {} });
  expect(reopened.plans.namespace("plate1", other.selection)?.known).toBe(true);
});

test("revalidate only checks the exact active saved pin through the SDK without editing or expiring it", async () => {
  const first = await setup();
  const { selection } = first.standard;
  expect(await first.apply({ mode: "restore", selection, translated: a })).toEqual(changed);
  const saved = await first.model.writeEditable();
  if (saved.status !== "ready") throw new Error(saved.status);
  const { model, plans, apply, standard, fine } = await setup(saved.file);
  const stamp = model.editStamp;
  const signal = plans.untilEdited("plate1");
  const request = { mode: "restore", selection, revalidate: true } as const;
  expect(await apply({ ...request, selection: fine.selection })).toEqual(refused("selection"));
  const restoreCatalog = standard.profiles;
  standard.profiles = fine.profiles;
  expect(await apply(request)).toEqual(refused("invalid-profile"));
  standard.profiles = restoreCatalog;
  expect(await apply(request)).toEqual({ status: "validated" });
  expect(plans.process("plate1")).toEqual({ global: a.global, plate: a.plate });
  expect(model.history).toEqual({ undo: false, redo: false, discard: false });
  expect(model.editStamp).toBe(stamp);
  expect(signal?.aborted).toBe(false);
});

test("unbound, ambiguous, stale or invalid settings and missing regions cannot seed an exact namespace", async () => {
  const { model, plans, apply, standard, other } = await setup();
  const { selection } = other;
  plans.select("plate1", standard.selection);
  const stamp = model.editStamp;
  const before = plans.read("plate1");
  const request = { mode: "restore", selection } as const;
  for (const translated of [
    { ...a, bindings: [] },
    { ...a, bindings: [...bindings, walls] },
    { ...a, bindings: [{ ...walls, unit: "mm" }, ...bindings.slice(1)] },
    { ...a, bindings: bindings.map((field) => (field.meaning === "purge" ? { ...field, role: "0-1" } : field)) },
    { ...a, local: { i0: { purge01: 10 } } },
    { ...a, global: { walls: 5 } },
    { ...a, local: { i0: { walls: 0 } } },
    { ...a, plate: { supports: false } },
  ]) {
    expect(await apply({ ...request, translated })).toEqual(refused("settings"));
  }
  for (const id of ["invalid", "i0.p1.f0", "i0.p0.f1"]) {
    expect(await apply({ ...request, translated: { ...a, local: { [id]: { walls: 2 } } } })).toEqual(
      refused("localSettings"),
    );
  }
  expect(model.editStamp).toBe(stamp);
  expect(plans.read("plate1")).toEqual(before);
  expect(plans.namespace("plate1", selection)).toMatchObject({ known: false, globalKnown: false, global: {} });
  expect(model.command({ type: "rename-plate", plate: "plate1", name: "Still editable" })).toBe(true);
});

test("the SDK validates translated dependencies before publishing any scope, even when masked by the plate", async () => {
  const { model, plans, apply, standard } = await setup();
  const { selection } = standard;
  const style: Binding = { scope: "process", key: "style", meaning: "style", role: "support", unit: null };
  const supports: Binding = { scope: "process", key: "supports", meaning: "enabled", role: "support", unit: null };
  const translated = {
    ...a,
    global: { style: "tree" },
    plate: { supports: true },
    bindings: [...bindings, style, supports],
  };
  const stamp = model.editStamp;
  const gate = standard.pause();
  const pending = apply({ mode: "restore", selection, translated });
  await gate.started;
  expect(plans.namespace("plate1", selection)).toMatchObject({ known: false, globalKnown: false });
  gate.resume();
  expect(await pending).toEqual(refused("settings"));
  expect(model.editStamp).toBe(stamp);
  expect(plans.namespace("plate1", selection)).toMatchObject({ known: false, globalKnown: false });
  expect(model.history).toEqual({ undo: false, redo: false, discard: false });
  expect(await apply({ mode: "restore", selection, translated: a })).toEqual(changed);
  expect(model.command({ type: "undo" })).toBe(true);
  expect(plans.namespace("plate1", selection)).toMatchObject({ known: false, globalKnown: false });
  expect(model.history).toEqual({ undo: false, redo: true, discard: false });
});
