import { expect, test } from "bun:test";
import type { Transform } from "@prism3d/shared/viewport";
import { COPY_LIMIT } from "../editor-copy";
import { EditorDocument } from "../editor-document";

const originals = [
  { number: 1, name: "Clip", items: 1 },
  { number: 2, name: "Base", items: 1 },
];
const clip = { source: 0, plate: 1, index: 0 };
const translate = (x: number): Transform => [
  [1, 0, 0],
  [0, 1, 0],
  [0, 0, 1],
  [x, 0, 0],
];
const clipCopies = [{ part: clip, placements: [translate(9), translate(18)] }];

function editor() {
  const document = new EditorDocument(
    () => true,
    () => {},
  );
  document.open(originals);
  return document;
}

test("copying a part makes one edit with independent identity and preserves sibling state", () => {
  const document = editor();
  const sibling = document.untilEdited("plate2");
  const copies = document.copyParts("plate1", clipCopies);
  expect(copies).toEqual([
    { ...clip, copy: 1 },
    { ...clip, copy: 2 },
  ]);
  expect(document.view(originals).map(({ items }) => items)).toEqual([3, 1]);
  expect(document.read("plate1")?.membership.placements).toEqual([
    { part: { ...clip, copy: 1 }, transform: translate(9) },
    { part: { ...clip, copy: 2 }, transform: translate(18) },
  ]);
  expect(sibling?.aborted).toBe(false);
  expect(document.command({ type: "undo" })).toBe(true);
  expect(document.view(originals).map(({ items }) => items)).toEqual([1, 1]);
  expect(document.command({ type: "redo" })).toBe(true);
  expect(document.read("plate1")?.membership.added).toEqual(copies ?? []);
});

test("undo and reopen never reuse a copy identity or turn a copy into its original", () => {
  const document = editor();
  document.copyParts("plate1", clipCopies);
  document.command({ type: "undo" });
  const reopened = editor();
  reopened.open(originals, document.snapshot());
  const [next] = reopened.copyParts("plate1", [{ part: clip, placements: [translate(9)] }]) ?? [];
  expect(next).toEqual({ ...clip, copy: 3 });
  if (!next) throw new Error("Expected a copied occurrence");
  expect(reopened.copyParts("plate1", [{ part: next, placements: [translate(30)] }])).toEqual([{ ...clip, copy: 4 }]);
  expect(reopened.beginMove("plate1", next)("plate2")?.apply()).toBe("plate2");
  expect(reopened.read("plate1")?.membership.excluded).toEqual([]);
  expect(reopened.read("plate2")?.membership.added).toEqual([next]);
  expect(reopened.editParts({ type: "remove-part", from: "plate2", part: next })).toBe(true);
  expect(reopened.view(originals).map(({ items }) => items)).toEqual([2, 1]);
});

test("a snapshot reopens placed copies with their labels' identities and does not reuse them", () => {
  const document = editor();
  const copies = document.copyParts("plate1", clipCopies);
  const reopened = editor();
  reopened.open(originals, document.snapshot());
  expect(reopened.read("plate1")?.membership).toEqual(document.read("plate1")?.membership);
  expect(reopened.view(originals).map(({ items }) => items)).toEqual([3, 1]);
  expect(reopened.copyParts("plate1", clipCopies)?.map(({ copy }) => copy)).toEqual([3, 4]);
  expect(reopened.read("plate1")?.membership.added.slice(0, 2)).toEqual(copies ?? []);
});

test("a copy starts unlocked and retains only its own lock through a move and removal history", () => {
  const document = editor();
  expect(document.setPartLock("plate1", [clip], true)).toBe(true);
  const [copy] = document.copyParts("plate1", clipCopies) ?? [];
  if (!copy) throw new Error("Missing copied occurrence");
  expect(document.read("plate1")?.lockedParts).toEqual([clip]);
  expect(document.setPartLock("plate1", [copy], true)).toBe(true);
  expect(document.setPartLock("plate1", [clip], false)).toBe(true);
  const move = document.beginMove("plate1", copy)("plate2");
  expect(move?.confirmation).toBe(null);
  expect(move?.apply()).toBe("plate2");
  expect(document.read("plate1")?.lockedParts).toEqual([]);
  expect(document.read("plate2")?.lockedParts).toEqual([copy]);
  expect(document.command({ type: "undo" })).toBe(true);
  expect(document.read("plate1")?.lockedParts).toEqual([copy]);
  expect(document.read("plate2")?.lockedParts).toEqual([]);
  expect(document.command({ type: "redo" })).toBe(true);
  expect(document.editParts({ type: "remove-part", from: "plate2", part: copy })).toBe(true);
  expect(document.read("plate2")?.lockedParts).toEqual([]);
  expect(document.command({ type: "undo" })).toBe(true);
  expect(document.read("plate2")?.lockedParts).toEqual([copy]);
});

test("oversized, duplicate and stale copy requests do not consume a history entry or any identity", () => {
  const document = editor();
  const oversized = Array.from({ length: COPY_LIMIT + 1 }, () => translate(1));
  expect(document.copyParts("plate1", [{ part: clip, placements: oversized }])).toBeUndefined();
  expect(document.copyParts("plate1", [...clipCopies, ...clipCopies])).toBeUndefined();
  expect(document.copyParts("plate2", clipCopies)).toBeUndefined();
  expect(document.copyParts("plate1", [])).toBeUndefined();
  expect(document.history).toEqual({ undo: false, redo: false });
  expect(document.copyParts("plate1", clipCopies)?.[0]).toEqual({ ...clip, copy: 1 });
});
