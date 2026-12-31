import { expect, test } from "bun:test";
import { EditorDocument } from "../editor-document";

const imported = [
  { number: 1, name: "First", items: 2 },
  { number: 3, name: "Third", items: 1 },
  { number: 7, name: "Seventh", items: 1 },
];
const part = { source: 0, plate: 3, index: 8 };

test("one move edits both plates, keeps sibling state, and never rewinds their revisions", () => {
  const changes: string[] = [];
  const document = new EditorDocument(
    () => true,
    () => changes.push("changed"),
  );
  document.open(imported);
  const first = document.untilEdited("plate1");
  const second = document.untilEdited("plate2");
  const sibling = document.untilEdited("plate3");
  const counts = () => document.view(imported).map(({ items }) => items);
  expect(document.beginMove("plate2", part)("plate1")?.apply()).toBe("plate1");
  expect(changes).toEqual(["changed"]);
  expect(counts()).toEqual([3, 0, 1]);
  expect(first?.aborted).toBe(true);
  expect(second?.aborted).toBe(true);
  expect(sibling?.aborted).toBe(false);
  expect(document.command({ type: "undo" })).toBe(true);
  expect(counts()).toEqual([2, 1, 1]);
  expect(document.command({ type: "redo" })).toBe(true);
  expect(counts()).toEqual([3, 0, 1]);
  expect(document.revision("plate1")).toBe(3);
  expect(document.revision("plate2")).toBe(3);
  expect(document.revision("plate3")).toBe(0);
});

test("locked moves stage both sides and new plate allocation until one undoable confirmation", () => {
  const document = new EditorDocument(
    () => true,
    () => {},
  );
  document.open(imported);
  const before = document.snapshot();
  expect(document.beginMove("plate2", part)(null)).toBeUndefined();
  expect(document.beginMove("plate2", part)("plate2")).toBeUndefined();
  expect(document.beginMove("plate4", part)("plate1")).toBeUndefined();
  expect(document.snapshot()).toEqual(before);

  expect(document.command({ type: "set-plate-lock", plate: "plate2", locked: true })).toBe(true);
  expect(document.command({ type: "set-plate-lock", plate: "plate2", locked: true })).toBe(false);
  const newPlate = document.beginMove("plate2", part)(null);
  expect(newPlate?.confirmation).toBe("out-of");
  expect(document.snapshot().nextPlate).toBe(4);
  expect(document.view(imported).map(({ id, items, locked }) => [id, items, locked])).toEqual([
    ["plate1", 2, false],
    ["plate2", 1, true],
    ["plate3", 1, false],
  ]);
  expect(newPlate?.apply()).toBe("plate4");
  expect(newPlate?.apply()).toBeUndefined();
  expect(document.read("plate4")).toMatchObject({ name: "Third", locked: false, membership: { added: [part] } });
  expect(document.read("plate2")).toMatchObject({ locked: true, membership: { excluded: [8] } });
  expect(document.command({ type: "undo" })).toBe(true);
  expect(document.read("plate4")).toBeUndefined();
  expect(document.read("plate2")?.locked).toBe(true);
  expect(document.command({ type: "redo" })).toBe(true);
  expect(document.read("plate4")?.membership.added).toEqual([part]);
});

test("lock changes and history replay never let an older move apply to an apparently identical document", () => {
  const document = new EditorDocument(
    () => true,
    () => {},
  );
  document.open(imported);
  const lock = (plate: "plate1" | "plate2") => document.command({ type: "set-plate-lock", plate, locked: true });
  lock("plate1");
  lock("plate2");
  const before = document.snapshot();
  const stage = document.beginMove("plate2", part);
  const pending = stage("plate1");
  expect(pending?.confirmation).toBe("between");
  expect(document.command({ type: "undo" })).toBe(true);
  expect(document.command({ type: "redo" })).toBe(true);
  expect(document.snapshot()).toEqual(before);
  expect(stage("plate1")).toBeUndefined();
  expect(pending?.apply()).toBeUndefined();
  expect(document.snapshot()).toEqual(before);

  expect(document.beginMove("plate1", part)("plate2")).toBeUndefined();
  expect(document.command({ type: "undo" })).toBe(true);
  expect(document.history.redo).toBe(true);
  const incoming = document.beginMove("plate2", part)("plate1");
  expect(incoming?.confirmation).toBe("into");
  document.close();
  expect(incoming?.apply()).toBeUndefined();
});

test("membership survives a detached snapshot without using the earlier history", () => {
  const document = new EditorDocument(
    () => true,
    () => {},
  );
  document.open(imported);
  const external = { source: 2, plate: 1, index: 0 };
  const add = { type: "add-parts", to: "plate1", parts: [external] } as const;
  expect(document.editParts(add)).toBe(true);
  expect(document.editParts(add)).toBe(false);
  expect(document.editParts({ type: "remove-part", from: "plate2", part })).toBe(true);
  const reopened = new EditorDocument(
    () => true,
    () => {},
  );
  reopened.open(imported, document.snapshot());
  expect(reopened.read("plate1")?.membership).toEqual({ excluded: [], added: [external] });
  expect(reopened.read("plate2")?.membership).toEqual({ excluded: [8], added: [] });
  expect(reopened.command({ type: "undo" })).toBe(false);
  expect(reopened.editParts({ type: "remove-part", from: "plate1", part: external })).toBe(true);
  expect(document.view(imported).map(({ items }) => items)).toEqual([3, 0, 1]);
  expect(reopened.view(imported).map(({ items }) => items)).toEqual([2, 0, 1]);
});
