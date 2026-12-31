import { expect, test } from "bun:test";
import { bodyId, type Sight, type Transform, type ViewBody } from "@prism3d/shared/viewport";
import { partPicker } from "../part-picker";
import { surfacePicker } from "../surface";

const top: Sight = {
  scale: 1,
  toward: [0, 0, 1],
  place: (point) => point,
  under: (x, y) => [x, y, 0],
};

const triangle = (id: string, z: number, leg = 4): ViewBody => ({
  id: bodyId(id),
  geometry: { points: new Float32Array([0, 0, z, leg, 0, z, 0, leg, z]) },
});

test("the last facet of a two-million-triangle STL is pickable even when Measure refuses the mesh", () => {
  const triangles = 2_000_000;
  const points = new Float32Array(triangles * 9);
  for (let i = 0; i < points.length; i += 9) {
    points[i + 2] = points[i + 5] = points[i + 8] = 4;
    points[i + 3] = points[i + 7] = 4;
  }
  // Every chunk's bounds intersect this sight line; only the final triangle does.
  points.set([2, 2, -3, 4, 2, -3, 2, 4, -3], points.length - 9);
  const dense: ViewBody = { id: bodyId("dense"), geometry: { points } };

  expect(partPicker([dense])(top, { x: 2.75, y: 2.75 })).toBe(dense);
  expect(surfacePicker([dense]).status).toBe("too-dense");
});

test("a sight line through a mesh's bounds but outside its triangles misses", () => {
  const pick = partPicker([triangle("mesh", 2)]);
  expect(pick(top, { x: 3, y: 3 })).toBeUndefined();
  expect(pick(top, { x: 5, y: 3 })).toBeUndefined();
});

test("the greatest signed triangle depth wins, even behind the target plane", () => {
  const front = triangle("front", -2, 6);
  const back = triangle("back", -8, 8);
  const boundsOnly = triangle("bounds-only", 4);
  expect(partPicker([front, boundsOnly, back])(top, { x: 2.5, y: 2.5 })).toBe(front);
});

test("coincident opaque parts pick the last drawn occurrence", () => {
  const first = triangle("first", 1);
  const last = { ...first, id: bodyId("last") };
  expect(partPicker([first, last])(top, { x: 1, y: 1 })).toBe(last);
});

test("a later chunk can occlude a different body when the first chunk misses", () => {
  const geometry = {
    points: new Float32Array([10, 0, 3, 14, 0, 3, 10, 4, 3, 0, 0, 2, 4, 0, 2, 0, 4, 2]),
    triangles: new Uint32Array(3 * 1025),
  };
  for (let i = 0; i < geometry.triangles.length; i += 3) geometry.triangles.set([0, 1, 2], i);
  geometry.triangles.set([3, 4, 5], geometry.triangles.length - 3);
  const front = { id: bodyId("chunked"), geometry };
  expect(partPicker([triangle("back", 1), front])(top, { x: 1, y: 1 })).toBe(front);
});

test("hidden solids, plate lines and degenerate triangles cannot occlude a visible part", () => {
  const visible = triangle("visible", 1);
  const hidden: ViewBody = { ...triangle("hidden", 3), visible: false };
  const grid: ViewBody = {
    id: bodyId("grid"),
    geometry: { lines: true, points: new Float32Array([0, 0, 5, 4, 0, 5, 0, 4, 5, 4, 4, 5]) },
  };
  const degenerate: ViewBody = {
    id: bodyId("degenerate"),
    geometry: { points: new Float32Array([0, 0, 4, 1, 1, 4, 2, 2, 4]) },
  };
  expect(partPicker([visible, hidden, grid, degenerate])(top, { x: 1, y: 1 })).toBe(visible);
});

test("shared indexed geometry is picked at each occurrence's affine placement and compared in world depth", () => {
  const geometry = {
    points: new Float32Array([4, 0, 0, 90, 90, 90, 0, 4, 0, 0, 0, 0]),
    triangles: new Uint32Array([3, 2, 0]),
  };
  const occurrence = (id: string, x: number, z: number, scaleZ: number): ViewBody => {
    const transform: Transform = [
      [0, -2, 0],
      [-3, 0, 0],
      [1, 2, scaleZ],
      [x, 12, z],
    ];
    return { id: bodyId(id), geometry, transform };
  };
  const front = occurrence("original", 10, -2, 0.5);
  const back = occurrence("overlap", 10, -6, 8);
  const copy = occurrence("copy", 30, -2, 0.5);
  const pick = partPicker([front, back, copy]);
  expect(pick(top, { x: 7, y: 10 })).toBe(front);
  expect(pick(top, { x: 27, y: 10 })).toBe(copy);
  expect(pick(top, { x: 17, y: 10 })).toBeUndefined();
  expect(partPicker([copy])(top, { x: 7, y: 10 })).toBeUndefined();
});

test("a flattened occurrence can still display and hit a triangle", () => {
  const flat: ViewBody = {
    ...triangle("flat", 3),
    transform: [
      [1, 0, 0],
      [0, 1, 0],
      [0, 0, 0],
      [10, 0, -2],
    ],
  };
  const pick = partPicker([flat]);
  expect(pick(top, { x: 11, y: 1 })).toBe(flat);
  expect(pick(top, { x: 13, y: 3 })).toBeUndefined();
});
