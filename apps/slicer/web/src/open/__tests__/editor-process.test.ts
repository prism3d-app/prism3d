import { expect, test } from "bun:test";
import type { Setting } from "@prism3d/slicer-sdk/protocol";
import { EditorDocument } from "../editor-document";
import { selectionKey } from "../editor-plan";
import type { ProcessEdit } from "../editor-process";
import { CONTROL_BYTES } from "../plate-input";
import { PlatePlans } from "../plate-plans";

const selection = { distributionId: "fixture", key: "profile-a", slots: 1 };
const settings: readonly Setting[] = [
  { scope: "process", key: "walls", type: "number", min: 1, max: 8, unit: "count" },
  { scope: "process", key: "fill", type: "number", min: 0, max: 100, unit: "%" },
  { scope: "process", key: "support", type: "boolean" },
  { scope: "process", key: "seam", type: "choice", choices: ["near", "rear"] },
  { scope: "machine", key: "fan", type: "boolean" },
];
const target = { selection, settings };
const global = { plate: "plate1", scope: "global", target, key: "walls" } as const;
const plate = { ...global, scope: "plate" } as const;
const imported = [
  { number: 1, name: null },
  { number: 2, name: null },
];

function setup(writable = () => true) {
  const document = new EditorDocument(
    () => true,
    () => {},
    writable,
  );
  document.open(imported);
  const plans = new PlatePlans(undefined, document, async () => "unavailable");
  plans.select("plate1", selection);
  plans.select("plate2", selection);
  document.capture().checkpoint();
  const invalidated: string[] = [];
  document.invalidateServer = (id) => invalidated.push(id);
  return { document, plans, invalidated };
}

test("Global edits and replay expire only matching, unmasked inputs and never advance geometry", () => {
  const { document, plans, invalidated } = setup();
  expect(plans.stageProcess({ ...plate, value: 5 })?.()).toBe(true);
  const before = document.revisions.geometry("plate1");
  const one = plans.untilEdited("plate1");
  const two = plans.untilEdited("plate2");
  expect(plans.stageProcess({ ...global, value: 3 })?.()).toBe(true);
  expect([one?.aborted, two?.aborted]).toEqual([false, true]);
  expect(document.command({ type: "undo" })).toBe(true);
  expect(plans.process("plate1")).toEqual({ global: {}, plate: { walls: 5 } });
  expect(document.command({ type: "redo" })).toBe(true);
  expect(plans.process("plate1")).toEqual({ global: { walls: 3 }, plate: { walls: 5 } });
  expect(invalidated).toEqual(["plate1", "plate2", "plate2", "plate2"]);
  expect(document.revisions.geometry("plate1")).toBe(before);
});

test("overriding walls does not mask zero fill, and resetting an absent setting preserves redo", () => {
  const { document, plans } = setup();
  plans.stageProcess({ ...plate, value: 5 })?.();
  const one = plans.untilEdited("plate1");
  expect(plans.stageProcess({ ...global, key: "fill", value: 0 })?.()).toBe(true);
  expect(one?.aborted).toBe(true);
  expect(plans.process("plate1")?.global).toEqual({ fill: 0 });
  expect(document.command({ type: "undo" })).toBe(true);
  expect(document.command({ type: "undo" })).toBe(true);
  expect(document.hasChanges).toBe(false);
  expect(document.history.redo).toBe(true);
  expect(plans.stageProcess({ ...global, value: null })).toBeUndefined();
  expect(document.history.redo).toBe(true);
});

test("equal plate values pin intent without invalidating an identical recipe; reset resumes inheritance", () => {
  const { plans, document } = setup();
  plans.stageProcess({ ...global, value: 3 })?.();
  const signal = plans.untilEdited("plate1");
  expect(plans.stageProcess({ ...plate, value: 3 })?.()).toBe(true);
  expect(plans.stageProcess({ ...plate, value: 3 })).toBeUndefined();
  plans.stageProcess({ ...global, value: 4 })?.();
  expect(plans.process("plate1")).toEqual({ global: { walls: 4 }, plate: { walls: 3 } });
  expect(signal?.aborted).toBe(false);
  plans.stageProcess({ ...global, value: 3 })?.();
  expect(plans.stageProcess({ ...plate, value: null })?.()).toBe(true);
  expect(signal?.aborted).toBe(false);
  plans.stageProcess({ ...global, value: null })?.();
  expect(signal?.aborted).toBe(true);
  expect(document.hasChanges).toBe(false);
  expect(document.snapshot()).not.toHaveProperty("globalProcess");
});

test("invalid, canceled, superseded and read-only changes leave state and history alone", () => {
  let writable = true;
  const { plans, document, invalidated } = setup(() => writable);
  const stamp = document.editStamp;
  const canceled = plans.stageProcess({ ...global, value: 3 });
  expect(canceled).toBeDefined();
  const invalid: ProcessEdit[] = [
    { ...global, value: Number.NaN },
    { ...plate, value: 0 },
    { ...global, value: 9 },
    { ...global, value: "3" },
    { ...global, key: "seam", value: "random" },
    { ...global, key: "support", value: 1 },
    { ...global, key: "fan", value: false },
    { ...global, plate: "plate9", value: 5 },
    { ...plate, target: { selection: { ...selection, key: "other" }, settings }, value: 5 },
  ];
  for (const change of invalid) expect(plans.stageProcess(change)).toBeUndefined();
  const large = "x".repeat(CONTROL_BYTES);
  const oversized = {
    selection,
    settings: [{ scope: "process", key: "seam", type: "choice", choices: [large] }],
  } as const;
  for (const scope of ["plate", "global"] as const)
    expect(plans.stageProcess({ ...global, target: oversized, scope, key: "seam", value: large })).toBeUndefined();
  writable = false;
  expect(plans.stageProcess({ ...global, value: 4 })).toBeUndefined();
  expect(canceled?.()).toBe(false);
  expect(document.editStamp).toBe(stamp);
  expect(document.hasChanges).toBe(false);
  expect(invalidated).toEqual([]);
  writable = true;
  const staged = plans.stageProcess({ ...global, value: 4 });
  plans.select("plate1", { ...selection, slots: 2 });
  document.command({ type: "undo" });
  expect(staged?.()).toBe(false);
  expect(document.hasChanges).toBe(false);
});

test("a project checkpoint retains inactive selections; resume and discard restore sparse values", () => {
  const { plans, document } = setup();
  const other = { ...selection, key: "second profile" };
  plans.select("plate2", other);
  const unaffected = plans.untilEdited("plate2");
  const edit = plans.stageProcess({ ...global, key: "support", value: false });
  expect(edit?.()).toBe(true);
  expect(edit?.()).toBe(false);
  expect(unaffected?.aborted).toBe(false);
  expect(plans.process("plate2")).toEqual({ global: {}, plate: {} });
  plans.stageProcess({ ...global, key: "seam", value: "near" })?.();
  const second = { ...global, target: { selection: other, settings }, plate: "plate2" } as const;
  expect(plans.stageProcess({ ...second, value: 8 })?.()).toBe(true);
  document.setPhysicalTarget({ modelId: "fixture", surfaceId: null, nozzleId: null });
  document.capture().checkpoint();
  const baseline = document.snapshot(true);
  expect(baseline.globalProcess).toEqual({
    [selectionKey(selection)]: { support: false, seam: "near" },
    [selectionKey(other)]: { walls: 8 },
  });
  plans.stageProcess({ ...global, key: "support", value: null })?.();
  expect(document.hasChanges).toBe(true);
  plans.stageProcess({ ...global, key: "support", value: false })?.();
  expect(document.hasChanges).toBe(false);
  plans.stageProcess({ ...second, value: 6 })?.();
  const resumed = setup();
  resumed.document.open(imported, document.snapshot(), baseline);
  expect(resumed.plans.process("plate2")?.global).toEqual({ walls: 6 });
  expect(resumed.document.stageDiscard()?.()).toBe(true);
  expect(resumed.plans.process("plate2")?.global).toEqual({ walls: 8 });
  expect(resumed.document.hasChanges).toBe(false);
  expect(resumed.plans.process("plate9")).toBeUndefined();
});

test("a plate reset removes only the selected process key, including on a plate with part settings", () => {
  const { plans, document } = setup();
  const overrides = {
    distributionId: selection.distributionId,
    machine: { fan: true },
    process: { walls: 2, support: false },
    filaments: [{ heat: 230 }],
    local: { i0: { walls: 4 } },
  };
  expect(plans.configure("plate1", selection, overrides)).toBe(true);
  expect(plans.stageProcess({ ...global, value: 3 })?.()).toBe(true);
  expect(plans.stageProcess({ ...plate, value: null })?.()).toBe(true);
  expect(plans.process("plate1")).toEqual({ global: { walls: 3 }, plate: { support: false } });
  expect(plans.stageProcess({ ...plate, key: "support", value: null })?.()).toBe(true);
  expect(plans.read("plate1")?.overrides).toEqual({ ...overrides, process: {} });
  expect(document.command({ type: "undo" })).toBe(true);
  expect(document.command({ type: "undo" })).toBe(true);
  expect(plans.read("plate1")?.overrides).toEqual(overrides);
});
