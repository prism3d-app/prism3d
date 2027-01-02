import { expect, test } from "bun:test";
import { IDENTITY } from "../../../../../../shared/web/src/viewport/geometry";
import { useGeneric } from "../../profiles/__tests__/generic";
import { EditorDocument } from "../editor-document";
import { PlatePlans } from "../plate-plans";

const part = { source: 0, plate: 1, index: 0 };
const other = { ...part, index: 1 };
const selection = { distributionId: "fixture", key: "native", slots: 1 };

function setup(plain = false) {
  const document = new EditorDocument(
    () => true,
    () => {},
  );
  document.open([{ number: 1, name: null, items: 2 }], undefined, undefined, plain);
  useGeneric(document);
  document.capture().checkpoint();
  const plans = new PlatePlans(undefined, document, async () => "unavailable");
  return { document, plans };
}

test("a part reset restores inheritance without touching sibling scopes or geometry", () => {
  const { document, plans } = setup();
  plans.changeDraft("plate1", "global", "walls", 3);
  plans.changeDraft("plate1", "plate", "walls", 0);
  document.capture().checkpoint();
  const pending = plans.untilEdited("plate1");
  const ref = { ...part };
  expect(plans.changeDraft("plate1", ref, "walls", 0)).toBe("changed");
  expect(pending?.aborted).toBe(true);
  expect(document.hasChanges).toBe(true);
  ref.index = 1;
  const local = plans.draftPart("plate1", part);
  expect(local).toEqual({ walls: 0 });
  if (local) Reflect.set(local, "walls", 9);
  expect(plans.draftPart("plate1", other)).toEqual({});
  expect(plans.draftLocal("plate1")).toEqual({ i0: { walls: 0 } });
  expect(plans.changeDraft("plate1", part, "walls", null)).toBe("changed");
  expect(plans.draft("plate1")).toEqual({ global: { walls: 3 }, plate: { walls: 0 } });
  expect(document.snapshot().plates[0]).not.toHaveProperty("draftParts");
  expect(document.hasChanges).toBe(false);
  expect(document.command({ type: "undo" })).toBe(true);
  expect(plans.draftPart("plate1", part)).toEqual({ walls: 0 });
  expect(document.command({ type: "redo" })).toBe(true);
  expect(plans.draftPart("plate1", part)).toEqual({});
  expect(document.revisions.geometry("plate1")).toBe(0);
});

test("a part accepts only local fields and preserves sparse explicit values across checkpoints", () => {
  const { document, plans } = setup(true);
  const values = { walls: 2, top: 0, bottom: 4, pattern: "Gyroid", density: 22, width: 0.4 };
  for (const [key, value] of Object.entries(values)) {
    expect(plans.changeDraft("plate1", other, key, value)).toBe("changed");
  }
  plans.changeDraft("plate1", part, "top", 2);
  document.capture().checkpoint();
  const local = plans.draftLocal("plate1");
  expect(local).toEqual({ "i0.p0.f0": { top: 2 }, "i0.p1.f0": values });
  Reflect.set(local["i0.p1.f0"] ?? {}, "top", 23);
  expect(plans.draftPart("plate1", other)).toEqual(values);
  const stamp = document.editStamp;
  expect(plans.changeDraft("plate1", other, "height", 0.2)).toBe("invalid");
  expect(plans.changeDraft("plate1", other, "walls", 2)).toBe("invalid");
  expect(plans.changeDraft("plate1", part, "top", 1.5)).toBe("invalid");
  expect(plans.changeDraft("plate1", part, "walls", null)).toBe("invalid");
  expect(document.editStamp).toBe(stamp);
  for (const key of Object.keys(values)) plans.changeDraft("plate1", other, key, null);
  expect(document.hasChanges).toBe(true);
  for (const [key, value] of Object.entries(values).reverse()) plans.changeDraft("plate1", other, key, value);
  expect(document.hasChanges).toBe(false);
});

function copiedParts() {
  const { document, plans } = setup();
  plans.changeDraft("plate1", part, "density", 10);
  const [copy, sibling] = document.copyParts("plate1", [{ part, placements: [IDENTITY, IDENTITY] }]) ?? [];
  if (!copy || !sibling) throw new Error("Missing copies");
  return { document, plans, copy, sibling };
}

test("each copy keeps its own exceptions through a move", () => {
  const { document, plans, copy, sibling } = copiedParts();
  expect(plans.draftPart("plate1", copy)).toEqual({ density: 10 });
  expect(plans.changeDraft("plate1", copy, "density", 20)).toBe("changed");
  expect(plans.draftLocal("plate1")).toEqual({ i0: { density: 10 } });
  expect(document.beginTransfer("plate1", [part, copy])(null)?.apply()).toBe("plate2");
  expect(plans.draftPart("plate2", copy)).toEqual({ density: 20 });
  expect(plans.draftLocal("plate2")).toEqual({});
  expect(plans.draftLocal("plate1")).toEqual({});
  expect(plans.draftPart("plate1", sibling)).toEqual({ density: 10 });
  expect(plans.hasDraft("plate1")).toBe(true);
});

test("removing a moved copy drops only its exception and undo restores it", () => {
  const { document, plans, copy } = copiedParts();
  plans.changeDraft("plate1", copy, "density", 20);
  document.beginTransfer("plate1", [part, copy])(null)?.apply();
  expect(document.editParts({ type: "remove-part", from: "plate2", part: copy })).toBe(true);
  expect(document.read("plate2")?.draftParts).toEqual([{ ref: part, values: { density: 10 } }]);
  expect(document.command({ type: "undo" })).toBe(true);
  expect(plans.draftPart("plate2", copy)).toEqual({ density: 20 });
  expect(document.command({ type: "undo" })).toBe(true);
  expect(plans.draftPart("plate1", copy)).toEqual({ density: 20 });
  expect(document.command({ type: "redo" })).toBe(true);
  expect(document.beginMove("plate2", part)("plate1")?.apply()).toBe("plate1");
  expect(plans.draftLocal("plate1")).toEqual({ i0: { density: 10 } });
  expect(document.editParts({ type: "remove-part", from: "plate2", part: copy })).toBe(true);
  expect(document.read("plate2")).not.toHaveProperty("draftParts");
  expect(plans.hasDraft("plate2")).toBe(false);
});

test("malformed, removed and wrong-plate references cannot introduce exceptions", () => {
  const { document, plans } = setup();
  document.editParts({ type: "remove-part", from: "plate1", part });
  const stamp = document.editStamp;
  const invalid = [
    part,
    { ...part, plate: 2 },
    { ...other, copy: 1 },
    { ...other, source: 1 },
    { ...other, index: -1 },
    Object.create(other),
  ];
  for (const ref of invalid) {
    expect(plans.changeDraft("plate1", ref, "walls", 2)).toBe("invalid");
    expect(plans.draftPart("plate1", ref)).toBeUndefined();
  }
  expect(document.editStamp).toBe(stamp);
  expect(plans.draftPart("plate9", other)).toBeUndefined();
  expect(plans.draftLocal("plate9")).toEqual({});
});

test("moving a pinned part carries native and offline exceptions separately, not its plate selection", () => {
  const { document, plans } = setup();
  plans.changeDraft("plate1", part, "walls", 2);
  plans.select("plate1", selection);
  plans.configure("plate1", selection, {
    distributionId: selection.distributionId,
    machine: {},
    process: { walls: 3 },
    filaments: [{}],
    local: { i0: { walls: 4 } },
  });
  expect(plans.hasDraft("plate1")).toBe(false);
  expect(plans.changeDraft("plate1", part, "walls", 5)).toBe("invalid");
  expect(document.beginTransfer("plate1", [part])(null)?.apply()).toBe("plate2");
  expect(plans.read("plate1")?.overrides).toMatchObject({ process: { walls: 3 }, local: {} });
  expect(document.read("plate1")).not.toHaveProperty("draftParts");
  expect(plans.read("plate2")?.selection).toBeNull();
  expect(plans.draftPart("plate2", part)).toEqual({ walls: 2 });
  expect(plans.changeDraft("plate2", part, "walls", 6)).toBe("changed");
  expect(document.beginMove("plate2", part)("plate1")?.apply()).toBe("plate1");
  expect(plans.read("plate1")?.overrides?.local).toEqual({ i0: { walls: 4 } });
  expect(plans.draftPart("plate1", part)).toEqual({ walls: 6 });
});
