import { expect, test } from "bun:test";
import { bodyId, type Camera, type Sight, sightOf, type Vector, type ViewBody } from "@prism3d/shared/viewport";
import { surfacePicker } from "../surface";

function top(scale: number): Sight {
  return {
    scale,
    toward: [0, 0, 1],
    place: ([x, y, z]) => [x * scale, y * scale, z],
    under: (x, y) => [x / scale, y / scale, 0],
  };
}

const a: Vector = [0, 0, 0];
const b: Vector = [40, 0, 0];
const c: Vector = [40, 30, 0];
const d: Vector = [0, 30, 0];

function soup(id: string, points: readonly Vector[]): ViewBody {
  return { id: bodyId(id), geometry: { points: new Float32Array(points.flat()) } };
}

const rectangle = soup("rectangle", [a, b, c, a, c, d]);
const indexed: ViewBody = {
  id: bodyId("indexed"),
  geometry: { points: new Float32Array([...a, ...b, ...c, ...d]), triangles: new Uint32Array([0, 1, 2, 0, 2, 3]) },
};

function ready(bodies: readonly ViewBody[]) {
  const picker = surfacePicker(bodies);
  if (picker.status !== "ready") throw new Error(`Expected pickable triangles, got ${picker.status}`);
  return picker;
}

test.each([rectangle, indexed])(
  "$id: the rectangle is one face with no triangulation diagonal in its outline",
  (body) => {
    const pick = ready([body]);
    const feature = pick.pickFeature(top(1), { x: 20, y: 15 }, "face");
    if (feature?.kind !== "face") throw new Error("Expected a planar face on the shared triangle edge");
    expect(feature.normal).toEqual([0, 0, 1]);
    expect(feature.triangles).toEqual(
      expect.arrayContaining([
        [a, b, c],
        [a, c, d],
      ]),
    );
    expect(feature.triangles).toHaveLength(2);
    expect(feature.outline).toEqual(
      expect.arrayContaining([
        [a, b],
        [b, c],
        [c, d],
        [a, d],
      ]),
    );
    expect(feature.outline).toHaveLength(4);
  },
);

test("a rectangle's diagonal is not an edge, but a nearby boundary across it is", () => {
  const pick = ready([rectangle]).pickFeature;
  expect(pick(top(1), { x: 20, y: 15 }, "edge")).toBeNull();
  // This hits the triangle without the bottom edge, which is still the closest boundary.
  expect(pick(top(1), { x: 3, y: 2.5 }, "edge")).toEqual({ kind: "edge", ends: [a, b] });
});

test("mesh edge reach is measured in screen pixels, not model millimetres", () => {
  const pick = ready([indexed]).pickFeature;
  expect(pick(top(1), { x: 20, y: 5 }, "edge")).toEqual({ kind: "edge", ends: [a, b] });
  expect(pick(top(2), { x: 40, y: 10 }, "edge")).toBeNull();
});

test("two equally close boundary segments do not choose an edge by iteration order", () => {
  expect(ready([indexed]).pickFeature(top(1), { x: 3, y: 3 }, "edge")).toBeNull();
});

test("a sharply bent join is selectable from its visible face, but a shallow join is not", () => {
  const bent = (rise: number) => soup("fold", [a, b, c, a, c, d, c, b, [60, 15, rise]]);
  const at = { x: 37, y: 14 };
  const sharp = ready([bent(20)]).pickFeature;
  expect(sharp(top(1), at, "edge")).toEqual({ kind: "edge", ends: [b, c] });
  expect(sharp(top(1), { x: 40, y: 14 }, "edge")).toEqual({ kind: "edge", ends: [b, c] });
  expect(sharp(top(1), { x: 40, y: 14 }, "face")).toBeNull();
  expect(ready([bent(0.1)]).pickFeature(top(1), at, "edge")).toBeNull();
});

test("a boundary occluded at the snap is unavailable even if the face is visible at the click", () => {
  const occluder = soup("hovering", [
    [18, -7, 8],
    [22, -7, 8],
    [20, -2, 8],
  ]);
  const camera: Camera = { angles: [-Math.PI / 2, Math.PI / 3], target: [20, 14, 30], scale: 1, offset: [2, -7] };
  const sight = sightOf(camera, [320, 200]);
  const [x, y] = sight.place([20, 4, 0]);
  expect(ready([occluder, rectangle]).pickFeature(sight, { x, y }, "edge")).toBeNull();
  expect(ready([{ ...occluder, visible: false }, rectangle]).pickFeature(sight, { x, y }, "edge")).toEqual({
    kind: "edge",
    ends: [a, b],
  });
});

test("face picks use the frontmost mesh and do not include the plate grid", () => {
  const points: readonly [Vector, Vector, Vector] = [
    [10, 10, 5],
    [30, 10, 5],
    [20, 20, 5],
  ];
  const front = soup("front", points);
  const grid: ViewBody = {
    id: bodyId("grid"),
    geometry: { lines: true, points: new Float32Array([0, 13, 9, 40, 13, 9]) },
  };
  const hit = ready([front, grid, rectangle]).pickFeature(top(1), { x: 20, y: 13 }, "face");
  if (hit?.kind !== "face") throw new Error("Expected the visible triangle's face");
  expect(hit.triangles).toEqual([points]);
});

test("one Float32 step of separation is not welded into a connected coplanar face", () => {
  const right: Vector = [1, 0, 0];
  const far: Vector = [1, 30, 0];
  const nextX = 1 + 2 ** -23;
  const patch = soup("two patches", [a, right, far, a, far, d, [nextX, 0, 0], [30, 0, 0], [nextX, 30, 0]]);
  const feature = ready([patch]).pickFeature(top(1), { x: 0.6, y: 8 }, "face");
  if (feature?.kind !== "face") throw new Error("Expected the rectangle's finite face");
  expect(feature.triangles).toEqual([
    [a, right, far],
    [a, far, d],
  ]);
});

test("a coplanar neighbor with reversed winding is still part of the same face", () => {
  const patch = soup("reverse wound", [a, b, c, a, d, c]);
  const feature = ready([patch]).pickFeature(top(1), { x: 20, y: 20 }, "face");
  if (feature?.kind !== "face") throw new Error("Expected a face joined across the diagonal");
  expect(feature.triangles).toEqual([
    [a, d, c],
    [a, b, c],
  ]);
  expect(feature.outline).toHaveLength(4);
});

test("overlapping patches at the same depth cannot select an edge by triangle order", () => {
  const overlap = soup("overlap", [a, b, c, a, c, d, [10, 2, 0], [30, 2, 0], [20, 15, 0]]);
  expect(ready([overlap]).pickFeature(top(1), { x: 20, y: 4 }, "edge")).toBeNull();
});

test("the triangulated face and its outline preserve a finite hole", () => {
  const e: Vector = [12, 10, 0];
  const f: Vector = [28, 10, 0];
  const g: Vector = [28, 20, 0];
  const h: Vector = [12, 20, 0];
  const triangles = [
    [a, b, f],
    [a, f, e],
    [b, c, g],
    [b, g, f],
    [c, d, h],
    [c, h, g],
    [d, a, e],
    [d, e, h],
  ];
  const pick = ready([soup("ring", triangles.flat())]).pickFeature;
  const feature = pick(top(1), { x: 20, y: 7 }, "face");
  if (feature?.kind !== "face") throw new Error("Expected a face around the hole");
  expect(feature.triangles).toHaveLength(8);
  expect(feature.triangles).toEqual(expect.arrayContaining(triangles));
  expect(feature.outline).toHaveLength(8);
  expect(feature.outline).toEqual(
    expect.arrayContaining([
      [a, b],
      [b, c],
      [c, d],
      [a, d],
      [f, e],
      [f, g],
      [g, h],
      [e, h],
    ]),
  );
  expect(pick(top(1), { x: 20, y: 15 }, "face")).toBeNull();
  expect(pick(top(1), { x: 20, y: 7 }, "edge")).toEqual({ kind: "edge", ends: [f, e] });
});

test("a run of almost coplanar triangles cannot drift away from a fixed plane or yield a partial face", () => {
  const strip: Vector[] = [];
  const heights = [0, 0, 0.00006, 0.00018, 0.00036];
  for (const [x, z] of heights.entries()) {
    const next = heights[x + 1];
    if (next === undefined) break;
    const low: Vector = [x, 0, z];
    const high: Vector = [x, 30, z];
    const right: Vector = [x + 1, 0, next];
    const rightHigh: Vector = [x + 1, 30, next];
    strip.push(low, right, rightHigh, low, rightHigh, high);
  }
  const pick = ready([soup("drifting", strip)]).pickFeature;
  expect(pick(top(1), { x: 0.4, y: 7 }, "face")).toBeNull();
  expect(pick(top(1), { x: 3.7, y: 7 }, "face")).toBeNull();
});

test("a nonmanifold mesh does not yield a partial feature and still supports point measurement", () => {
  const bad = soup("nonmanifold", [a, b, c, a, c, d, a, c, [20, 20, -10]]);
  const picker = ready([bad]);
  const at = { x: 20, y: 4 };
  expect(picker.pickFeature(top(1), at, "face")).toBeNull();
  expect(picker.pickFeature(top(1), at, "edge")).toBeNull();
  expect(picker.pick(top(1), at)).toEqual({ position: [20, 4, 0], normal: [0, 0, 1] });
});

test("a shared geometry's edge endpoints, face normal and finite area follow the clicked occurrence transform", () => {
  const placed: ViewBody = {
    ...indexed,
    id: bodyId("placed"),
    transform: [
      [2, 0, 2],
      [0, 3, 0],
      [0, 0, 1],
      [50, 20, 4],
    ],
  };
  const pick = ready([indexed, placed]).pickFeature;
  expect(pick(top(1), { x: 20, y: 4 }, "edge")).toEqual({ kind: "edge", ends: [a, b] });
  const start: Vector = [50, 20, 4];
  const end: Vector = [130, 20, 84];
  expect(pick(top(1), { x: 90, y: 24 }, "edge")).toEqual({ kind: "edge", ends: [start, end] });
  const hit = pick(top(1), { x: 90, y: 24 }, "face");
  if (hit?.kind !== "face") throw new Error("Expected the transformed rectangle's face");
  expect(hit.normal[0]).toBeCloseTo(-Math.SQRT1_2, 12);
  expect(hit.normal[1]).toBe(0);
  expect(hit.normal[2]).toBeCloseTo(Math.SQRT1_2, 12);
  expect(hit.triangles).toEqual([
    [start, end, [130, 110, 84]],
    [start, [130, 110, 84], [50, 110, 4]],
  ]);
  expect(hit.outline).toEqual(
    expect.arrayContaining([
      [start, end],
      [end, [130, 110, 84]],
    ]),
  );
});
