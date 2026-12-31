import { expect, test } from "bun:test";
import { EditorDocument } from "../editor-document";
import { emptyMembership } from "../part-membership";

const imported = [
  { number: 1, name: "First", items: 2 },
  { number: 3, name: "Third", items: 1 },
  { number: 7, name: "Seventh", items: 1 },
];
const part = { source: 0, plate: 3, index: 8 };

test("discard restores the opened order, names, membership and plans even after history is truncated or detached", () => {
  const document = new EditorDocument(
    () => true,
    () => {},
  );
  document.open(imported);
  const original = document.view(imported);
  const nextId = document.snapshot().nextPlate;
  expect(document.stageDiscard()).toBeUndefined();
  document.command({ type: "remove-plate", plate: "plate1" });
  document.command({ type: "reorder-plate", plate: "plate3", index: 0 });
  document.command({ type: "insert-plate", index: 1 });
  document.command({ type: "set-plate-lock", plate: "plate2", locked: true });
  expect(document.command({ type: "edit", plate: "plate3", edits: { materials: [0], layerHeights: [] } })).toBe(true);
  document.editParts({ type: "add-parts", to: "plate3", parts: [{ source: 1, plate: 1, index: 0 }] });
  for (let turn = 0; turn < 101; turn++) {
    document.command({ type: "rename-plate", plate: "plate2", name: `Draft ${turn}` });
  }
  const resumed = new EditorDocument(
    () => true,
    () => {},
  );
  resumed.open(imported, document.snapshot());
  for (const draft of [document, resumed]) {
    const signal = draft.untilEdited("plate3");
    const revision = draft.revisions.geometry("plate3");
    expect(draft.stageDiscard()?.()).toBe(true);
    expect(draft.view(imported)).toEqual(original);
    expect(draft.read("plate3")?.plan).toBeNull();
    expect(draft.history).toEqual({ undo: false, redo: false });
    expect(signal?.aborted).toBe(true);
    expect(draft.revisions.geometry("plate3")).toBeGreaterThan(revision);
    expect(draft.hasChanges).toBe(false);
    expect(draft.snapshot().nextPlate).toBeGreaterThan(nextId);
  }
});

test("a clean draft keeps redo, and a stale confirmation cannot discard intervening edits", () => {
  const document = new EditorDocument(
    () => true,
    () => {},
  );
  document.open(imported);
  document.command({ type: "rename-plate", plate: "plate1", name: "Draft" });
  const confirm = document.stageDiscard();
  document.command({ type: "undo" });
  expect(document.stageDiscard()).toBeUndefined();
  expect(document.history).toEqual({ undo: false, redo: true });
  document.command({ type: "redo" });
  expect(confirm?.()).toBe(false);
  expect(document.read("plate1")?.name).toBe("Draft");
  document.command({ type: "rename-plate", plate: "plate1", name: "First" });
  expect(document.stageDiscard()).toBeUndefined();
  expect(document.history.undo).toBe(true);
});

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
  expect(document.revisions.slice("plate1")).toBe(3);
  expect(document.revisions.slice("plate2")).toBe(3);
  expect(document.revisions.slice("plate3")).toBe(0);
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
  expect(document.beginMove("plate2", part)("plate1")?.apply()).toBe("plate1");
  expect(document.read("plate1")?.membership.placements).toEqual([placements[0]]);
  expect(document.read("plate2")?.membership.placements).toEqual([placements[1]]);
  expect(document.editParts({ type: "remove-part", from: "plate1", part })).toBe(true);
  expect(document.read("plate1")?.membership).toEqual(emptyMembership);
  expect(document.command({ type: "undo" })).toBe(true);
  expect(document.read("plate1")?.membership.placements).toEqual([placements[0]]);
});
