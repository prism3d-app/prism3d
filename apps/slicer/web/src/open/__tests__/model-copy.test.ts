import { expect, test } from "bun:test";
import { type Bounds, bodyId, type Transform, type ViewBody } from "@prism3d/shared/viewport";
import { EditorDocument } from "../editor-document";
import { ModelPlacement, type PlacementScene } from "../model-placement";
import { partKey } from "../part-placements";
import type { PreviewOccurrence } from "../preview-selection";

const source = { source: 0, plate: 1, index: 0 };
const second = { ...source, index: 1 };
const neighbour = { ...source, index: 2 };
const box = (x: number): Bounds => [
  [x, 0, 0],
  [x + 3, 3, 1],
];
const translate = (x: number): Transform => [
  [1, 0, 0],
  [0, 1, 0],
  [0, 0, 1],
  [x, 0, 0],
];
const shape = { points: new Float32Array([0, 0, 0, 3, 0, 0, 0, 3, 1]) };
const leaf = (id: string, x: number): ViewBody => ({ id: bodyId(id), geometry: shape, transform: translate(x) });
const part = (ref: PreviewOccurrence["part"], start: number, end: number, x: number): PreviewOccurrence => ({
  part: ref,
  name: "Part",
  start,
  end,
  bounds: box(x),
});

function fixture() {
  let available = true;
  const document = new EditorDocument(
    () => available,
    () => {},
  );
  document.open([
    { number: 1, name: null },
    { number: 2, name: null },
  ]);
  document.editParts({
    type: "position-parts",
    from: "plate1",
    placements: [{ part: source, transform: translate(4) }],
  });
  const scene: PlacementScene = {
    status: "ready",
    area: [
      [0, 0, 0],
      [22, 12, 1],
    ],
    bed: [
      [0, 0],
      [22, 0],
      [22, 12],
      [0, 12],
    ],
    bodies: [leaf("leaf-a", 4), leaf("leaf-b", 5), leaf("part-b", 12), leaf("neighbour", 18)],
    occurrences: [part(source, 0, 2, 4), part(second, 2, 3, 12), part(neighbour, 3, 4, 18)],
  };
  const model = new ModelPlacement(document);
  const member = document.read("plate1")?.membership;
  if (!member) throw new Error("No test plate");
  model.observe(scene, "plate1", member);
  const begin = (...parts: PreviewOccurrence["part"][]) =>
    model.beginCopy("plate1", scene, new Set(parts.map(partKey)));
  return {
    begin,
    document,
    model,
    scene,
    member,
    revoke: () => {
      available = false;
    },
  };
}

test("the same offset moves every leaf and the commit exactly reuses the previewed placement", () => {
  const { begin, document } = fixture();
  const pending = begin(source, second);
  expect(pending?.max).toBe(50);
  const draft = pending?.preview(2);
  expect(draft?.possibleOverlap).toBe(true);
  expect(draft?.bounds).toEqual([
    [4, 0, 0],
    [41, 3, 1],
  ]);
  expect(draft?.bodies.map(({ transform }) => transform?.[3][0])).toEqual([17, 18, 30, 31, 25, 38]);
  expect(draft?.bodies.every((body) => body.geometry === shape && body.translucent)).toBe(true);
  expect(document.read("plate1")?.membership.added).toEqual([]);
  expect(draft?.apply()).toBe(true);
  expect(draft?.apply()).toBe(false);
  expect(document.read("plate1")?.membership.placements?.map(({ transform }) => transform[3][0])).toEqual([
    4, 17, 30, 13, 26,
  ]);
  expect(document.read("plate2")?.membership.added).toEqual([]);
  expect(document.command({ type: "undo" })).toBe(true);
  expect(document.read("plate1")?.membership.added).toEqual([]);
});

test("rejects missing, oversized, stale and revoked geometry before allocating identities", () => {
  const { begin, document, model, scene, revoke } = fixture();
  expect(begin()).toBeUndefined();
  expect(begin({ ...source, index: 99 })).toBeUndefined();
  expect(model.beginCopy("plate2", scene, new Set([partKey(source)]))).toBeUndefined();
  const session = begin(source);
  expect(session?.preview(0)).toBeUndefined();
  expect(session?.preview(1.5)).toBeUndefined();
  expect(session?.preview(101)).toBeUndefined();
  const draft = session?.preview(1);
  expect(draft?.possibleOverlap).toBe(false);
  expect(document.command({ type: "undo" })).toBe(true);
  expect(document.command({ type: "redo" })).toBe(true);
  expect(draft?.apply()).toBe(false);
  expect(session?.preview(1)).toBeUndefined();
  expect(begin(source)).toBeUndefined();
  revoke();
  expect(draft?.apply()).toBe(false);
});

test("copy capacity protects draw limits and finite placement before showing a draft", () => {
  const { document, scene, member, model } = fixture();
  const first = scene.bodies[0];
  if (!first) throw new Error("Missing source");
  const tryCopy = (value: PlacementScene) => {
    model.observe(value, "plate1", member);
    return model.beginCopy("plate1", value, new Set([partKey(source)]));
  };
  expect(tryCopy({ ...scene, bodies: Array.from({ length: 2047 }, () => first) })).toBeUndefined();
  const heavy = { ...first, geometry: { points: new Float32Array(9_000_009) } };
  expect(tryCopy({ ...scene, bodies: [heavy, ...scene.bodies.slice(1)] })?.preview(1)).toBeUndefined();
  expect(
    tryCopy({
      ...scene,
      occurrences: [
        {
          ...part(source, 0, 2, 4),
          bounds: [
            [0, 0, 0],
            [1e8, 5, 5],
          ],
        },
      ],
    })?.preview(1),
  ).toBeUndefined();
  expect(
    tryCopy({ ...scene, bodies: [{ ...first, transform: translate(1e12) }, ...scene.bodies.slice(1)] })?.preview(1),
  ).toBeUndefined();
  expect(document.read("plate1")?.membership.added).toHaveLength(0);
});
