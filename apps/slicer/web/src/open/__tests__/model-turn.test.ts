import { expect, test } from "bun:test";
import type { Bounds, Transform } from "@prism3d/shared/viewport";
import { EditorDocument } from "../editor-document";
import { ModelPlacement, type PlacementScene } from "../model-placement";
import { partKey } from "../part-placements";
import type { TurnProposal } from "../turn-projection";

const parts = [0, 1, 2].map((index) => ({ source: 0, plate: 1, index }));
const [first, second, third] = parts as [(typeof parts)[number], (typeof parts)[number], (typeof parts)[number]];
const keys = new Set(parts.map(partKey));
const bounds: Bounds = [
  [0, 0, 0],
  [2, 3, 4],
];
const correction: Transform = [
  [1, 0, 0],
  [0, 0, 1],
  [0, -1, 0],
  [0, 2, 0],
];

function editor(read: (keys: readonly string[]) => Promise<TurnProposal | undefined>) {
  const document = new EditorDocument(
    () => true,
    () => {},
  );
  document.open([
    { number: 1, name: "First" },
    { number: 2, name: "Second" },
  ]);
  const scene: PlacementScene = {
    status: "ready",
    bodies: [],
    area: bounds,
    bed: [
      [0, 0],
      [10, 0],
      [10, 10],
    ],
    occurrences: parts.map((part, start) => ({ part, bounds, start, end: start + 1, name: null })),
  };
  const placement = new ModelPlacement(document, (_plate, keys) => read(keys));
  const present = () => {
    const plate = document.read("plate1");
    if (!plate) throw new Error("Missing plate");
    placement.observe(scene, "plate1", plate.membership);
    return placement.turn("plate1", scene, keys);
  };
  return { document, present };
}

const proposal = (parts: readonly (typeof first)[]): TurnProposal => ({
  edits: parts.map((part) => ({ part, correction, before: 20, after: 5 })),
  unchanged: 0,
  unverified: 0,
});

test("Turn leaves a locked part alone and commits the unlocked results in a single edit", async () => {
  const { document, present } = editor(async (requested) => {
    expect(requested).toEqual([partKey(first), partKey(third)]);
    return proposal([first, third]);
  });
  expect(document.setPartLock("plate1", [second], true)).toBe(true);
  const sibling = document.untilEdited("plate2");
  const turn = present();
  if (turn?.status !== "ready") throw new Error("Expected to turn the unlocked parts");
  expect(turn.locked).toBe(1);
  const result = await turn.estimate();
  expect(result?.apply()).toBe(true);
  expect(result?.apply()).toBe(false);
  expect(document.read("plate1")?.membership.placements).toEqual(
    proposal([first, third]).edits.map(({ part }) => ({ part, transform: correction })),
  );
  expect(document.read("plate1")?.lockedParts).toEqual([second]);
  expect(document.command({ type: "undo" })).toBe(true);
  expect(document.read("plate1")?.membership.placements).toBeUndefined();
  expect(document.read("plate1")?.lockedParts).toEqual([second]);
  expect(document.command({ type: "redo" })).toBe(true);
  expect(document.read("plate1")?.membership.placements?.length).toBe(2);
  expect(sibling?.aborted).toBe(false);
});

for (const change of ["part lock", "plate lock", "membership"] as const) {
  test(`Turn confirmation cannot apply after a ${change} edit`, async () => {
    const { document, present } = editor(async () => proposal([first]));
    const turn = present();
    if (turn?.status !== "ready") throw new Error("Expected proposal");
    const result = await turn.estimate();
    expect(result?.edits).toHaveLength(1);
    if (change === "part lock") expect(document.setPartLock("plate1", [first], true)).toBe(true);
    if (change === "plate lock")
      expect(document.command({ type: "set-plate-lock", plate: "plate1", locked: true })).toBe(true);
    if (change === "membership")
      expect(document.editParts({ type: "remove-part", from: "plate1", part: second })).toBe(true);
    expect(result?.apply()).toBe(false);
    expect(document.read("plate1")?.membership.placements).toBeUndefined();
    if (change === "plate lock") expect(present()?.status).toBe("plate-locked");
  });
}

test("Turn ignores a worker response received after its geometry changes", async () => {
  const reply = Promise.withResolvers<TurnProposal>();
  const { document, present } = editor(() => reply.promise);
  const turn = present();
  if (turn?.status !== "ready") throw new Error("Expected proposal");
  const estimate = turn.estimate();
  expect(document.editParts({ type: "remove-part", from: "plate1", part: second })).toBe(true);
  reply.resolve(proposal([first]));
  expect(await estimate).toBeUndefined();
});

test("Turn refuses a worker proposal that targets a skipped occurrence", async () => {
  const { document, present } = editor(async () => proposal([first, second]));
  expect(document.setPartLock("plate1", [second], true)).toBe(true);
  const turn = present();
  if (turn?.status !== "ready") throw new Error("Expected proposal");
  const result = await turn.estimate();
  expect(result?.apply()).toBe(false);
  expect(document.read("plate1")?.membership.placements).toBeUndefined();
  expect(document.setPartLock("plate1", [first, third], true)).toBe(true);
  expect(present()?.status).toBe("part-locked");
});
