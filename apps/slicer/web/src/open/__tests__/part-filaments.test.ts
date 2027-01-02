import { expect, test } from "bun:test";
import { IDENTITY } from "../../../../../../shared/web/src/viewport/geometry";
import { EditorDocument, type Plate } from "../editor-document";
import { newPlate } from "../editor-plates";
import { assignedSlot, withFilament } from "../part-filaments";
import type { PartRef } from "../part-membership";

const original = { source: 0, plate: 1, index: 0 };
const other = { ...original, index: 1 };
const imported = [{ number: 1, name: null, items: 2 }];
const first = { ...newPlate("plate1"), sourceNumber: 1 };

function assign(plate: Plate, ref: PartRef, slot: number) {
  const result = withFilament(plate, ref, slot);
  if (!result) throw new Error("Assignment refused");
  return result;
}

function opened(plate: Plate, baseline?: Plate) {
  const editor = new EditorDocument(
    () => true,
    () => {},
  );
  const snapshot = { nextPlate: 2, nextCopy: 1, plates: [plate] };
  editor.open(imported, snapshot, baseline && { ...snapshot, plates: [baseline] });
  return editor;
}

test("a default is an immutable occurrence edit, independent of geometry and profile selection", () => {
  const input = { ...original };
  const plate = assign(first, input, 255);
  input.index = 1;
  expect(first).not.toHaveProperty("filaments");
  expect(assignedSlot(plate, original)).toBe(255);
  expect(assignedSlot(plate, other)).toBeUndefined();
  expect(assignedSlot(undefined, original)).toBeUndefined();
  expect(withFilament(plate, original, 255)).toBeUndefined();
  const replacement = assign(plate, original, 0);
  expect(replacement.filaments).toEqual([{ ref: original, slot: 0 }]);
  expect(replacement.membership).toBe(first.membership);
  expect(replacement.plan).toBeNull();
  expect(assignedSlot(plate, original)).toBe(255);
});

test("invalid slots, foreign, malformed and excluded references cannot carry assignments", () => {
  const plate = assign(first, original, 3);
  for (const slot of [-1, 256, NaN, 0.5, Infinity]) {
    expect(withFilament(plate, original, slot)).toBeUndefined();
    expect(assignedSlot({ ...plate, filaments: [{ ref: original, slot }] }, original)).toBeUndefined();
  }
  const removed = { ...plate, membership: { added: [], excluded: [0] } };
  expect(assignedSlot(removed, original)).toBeUndefined();
  expect(withFilament(removed, original, 2)).toBeUndefined();
  for (const ref of [
    { ...original, index: -1 },
    { ...original, plate: 2 },
    { ...original, copy: 0 },
    { ...original, copy: 1 },
    { ...original, source: 1 },
    { ...original, extra: 0 },
    Object.assign(new Map(), original),
  ]) {
    expect(assignedSlot(plate, ref)).toBeUndefined();
    expect(withFilament(plate, ref, 1)).toBeUndefined();
  }
});

test("history compares actual assignments, not array order or just their count", () => {
  const baseline = assign(assign(first, original, 0), other, 1);
  const reordered = assign(assign(first, other, 1), original, 0);
  expect(opened(reordered, baseline).hasChanges).toBe(false);
  const editor = opened(assign(reordered, other, 2), baseline);
  expect(editor.hasChanges).toBe(true);
  expect(editor.stageDiscard()?.()).toBe(true);
  expect(assignedSlot(editor.read("plate1"), other)).toBe(1);
  expect(editor.hasChanges).toBe(false);
});

test("copies of moved copies inherit their own slot; delete, undo and redo keep siblings independent", () => {
  const editor = opened(assign(first, original, 0));
  expect(editor.hasChanges).toBe(true);
  const [copy] = editor.copyParts("plate1", [{ part: original, placements: [IDENTITY] }]) ?? [];
  const plate = editor.read("plate1");
  if (!plate || !copy) throw new Error("Missing copy");
  expect(assignedSlot(plate, copy)).toBe(0);
  const snapshot = editor.snapshot();
  editor.open(imported, { ...snapshot, plates: [assign(plate, copy, 255)] });
  expect(editor.beginTransfer("plate1", [copy])(null)?.apply()).toBe("plate2");
  expect(editor.read("plate1")?.filaments).toEqual([{ ref: original, slot: 0 }]);
  const [next] = editor.copyParts("plate2", [{ part: copy, placements: [IDENTITY] }]) ?? [];
  if (!next) throw new Error("Missing second copy");
  expect(assignedSlot(editor.read("plate2"), next)).toBe(255);
  expect(editor.beginMove("plate2", next)("plate1")?.apply()).toBe("plate1");
  expect(editor.editParts({ type: "remove-part", from: "plate2", part: copy })).toBe(true);
  expect(editor.read("plate2")).not.toHaveProperty("filaments");
  editor.command({ type: "undo" });
  expect(editor.read("plate2")?.filaments).toEqual([{ ref: copy, slot: 255 }]);
  editor.command({ type: "redo" });
  expect(editor.read("plate2")).not.toHaveProperty("filaments");
  expect(assignedSlot(editor.read("plate1"), next)).toBe(255);
  expect(editor.editParts({ type: "remove-part", from: "plate1", part: original })).toBe(true);
  expect(editor.read("plate1")?.filaments).toEqual([{ ref: next, slot: 255 }]);
});
