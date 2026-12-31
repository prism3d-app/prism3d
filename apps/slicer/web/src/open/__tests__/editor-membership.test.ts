import { expect, test } from "bun:test";
import { EditorDocument } from "../editor-document";
import { emptyMembership } from "../part-membership";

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
  expect(document.editParts({ type: "move-part", from: "plate2", to: "plate1", part })).toBe(true);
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

test("a group placement is one history entry and its correction follows a moved part", () => {
  const document = new EditorDocument(
    () => true,
    () => {},
  );
  document.open(imported);
  const second = { source: 8, plate: 1, index: 0 };
  expect(document.editParts({ type: "add-parts", to: "plate2", parts: [second] })).toBe(true);
  const transform = [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
    [5, 7, 0],
  ] as const;
  const placements = [
    { part, transform },
    { part: second, transform },
  ] as const;
  const command = { type: "position-parts", from: "plate2", placements } as const;
  const sibling = document.untilEdited("plate3");
  const oldPlate = document.untilEdited("plate2");
  expect(document.editParts(command)).toBe(true);
  expect(oldPlate?.aborted).toBe(true);
  expect(sibling?.aborted).toBe(false);
  expect(document.editParts(command)).toBe(false);
  expect(document.editParts({ ...command, from: "plate1" })).toBe(false);
  expect(document.read("plate2")?.membership.placements).toEqual(placements);
  expect(document.command({ type: "undo" })).toBe(true);
  expect(document.read("plate2")?.membership.placements).toBeUndefined();
  expect(document.command({ type: "redo" })).toBe(true);
  expect(document.editParts({ type: "move-part", from: "plate2", to: "plate1", part })).toBe(true);
  expect(document.read("plate1")?.membership.placements).toEqual([placements[0]]);
  expect(document.read("plate2")?.membership.placements).toEqual([placements[1]]);
  expect(document.editParts({ type: "remove-part", from: "plate1", part })).toBe(true);
  expect(document.read("plate1")?.membership).toEqual(emptyMembership);
  expect(document.command({ type: "undo" })).toBe(true);
  expect(document.read("plate1")?.membership.placements).toEqual([placements[0]]);
});
