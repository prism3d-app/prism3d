import { expect, test } from "bun:test";
import type { Bounds, Transform } from "@prism3d/shared/viewport";
import { EditorDocument } from "../editor-document";
import { ModelPlacement, type PlacementScene } from "../model-placement";
import { partKey } from "../part-placements";
import type { OrientProposal } from "../turn-projection";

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

function editor(read: (keys: readonly string[]) => Promise<OrientProposal | undefined>) {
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
  const placement = new ModelPlacement(document, undefined, (_plate, requested) => read(requested));
  const present = () => {
    const plate = document.read("plate1");
    if (!plate) throw new Error("Missing plate");
    placement.observe(scene, "plate1", plate.membership);
    return placement.orient("plate1", scene, keys);
  };
  return { document, present };
}

const proposal = (moved: readonly (typeof first)[]): OrientProposal => ({
  edits: moved.map((part) => ({ part, correction })),
  unchanged: 0,
  unverified: 0,
});

test("a mixed selection orients only the unlocked parts as one undo", async () => {
  const { document, present } = editor(async (requested) => {
    expect(requested).toEqual([partKey(first), partKey(third)]);
    return proposal([first, third]);
  });
  expect(document.setPartLock("plate1", [second], true)).toBe(true);
  const orient = present();
  if (orient?.status !== "ready") throw new Error("Expected to orient the unlocked parts");
  expect(orient.locked).toBe(1);
  const result = await orient.run();
  expect(result).toEqual({ moved: 2, unchanged: 0, unverified: 0 });
  expect(document.read("plate1")?.membership.placements).toEqual([
    { part: first, transform: correction },
    { part: third, transform: correction },
  ]);
  expect(document.read("plate1")?.lockedParts).toEqual([second]);
  expect(document.command({ type: "undo" })).toBe(true);
  expect(document.read("plate1")?.membership.placements).toBeUndefined();
  expect(document.read("plate1")?.lockedParts).toEqual([second]);
  expect(document.command({ type: "redo" })).toBe(true);
  expect(document.read("plate1")?.membership.placements?.map(({ part }) => part)).toEqual([first, third]);
});

test("a locked plate is not oriented and does not ask the worker", async () => {
  let called = false;
  const { document, present } = editor(async () => {
    called = true;
    return proposal([first]);
  });
  expect(document.command({ type: "set-plate-lock", plate: "plate1", locked: true })).toBe(true);
  expect(present()?.status).toBe("plate-locked");
  expect(called).toBe(false);
  expect(document.read("plate1")?.membership.placements).toBeUndefined();
});

test("a fully locked selection is not oriented", async () => {
  const { document, present } = editor(async () => proposal([first]));
  expect(document.setPartLock("plate1", [first, second, third], true)).toBe(true);
  expect(present()?.status).toBe("part-locked");
  expect(document.read("plate1")?.membership.placements).toBeUndefined();
});
