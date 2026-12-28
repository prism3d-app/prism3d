import { expect, test } from "bun:test";
import type { Transform, Vector } from "@prism3d/shared/viewport";
import { place } from "../../../../../../shared/web/src/viewport/geometry";
import { type FeatureReading, type MeasurePick, readFeatures } from "../feature-reading";

type Triangle = readonly [Vector, Vector, Vector];

const point = (position: Vector, normal: Vector | null = null): MeasurePick => ({ kind: "point", position, normal });
const edge = (a: Vector, b: Vector): MeasurePick => ({ kind: "edge", ends: [a, b] });
const face = (triangles: readonly Triangle[], normal: Vector = [0, 0, 1]): MeasurePick => ({
  kind: "face",
  triangles,
  normal,
  outline: [],
});
const flat: Triangle = [
  [0, 0, 0],
  [4, 0, 0],
  [0, 4, 0],
];

test("a single point or an unsupported number of picks has no reading", () => {
  const pick = point([0, 0, 0]);
  expect(readFeatures([])).toEqual([]);
  expect(readFeatures([pick])).toEqual([]);
  expect(readFeatures([pick, pick, pick])).toEqual([]);
});

test("a single edge reports its endpoint length", () => {
  expect(readFeatures([edge([1, 2, 3], [4, 6, 3])])).toEqual([{ kind: "length", value: 5 }]);
});

test("a single face sums triangle areas regardless of winding, not the area of its hull", () => {
  const reversed: Triangle = [
    [6, 0, 0],
    [6, 2, 0],
    [9, 0, 0],
  ];
  expect(readFeatures([face([flat, reversed])])).toEqual([{ kind: "area", value: 11 }]);
});

test("two points retain position distance and the smaller plane angle in degrees", () => {
  expect(readFeatures([point([1, 2, 3], [0, 0, 2]), point([4, 6, 3], [0, 0, -3])])).toEqual([
    { kind: "distance", value: 5 },
    { kind: "angle", value: 0 },
  ]);
});

const invalidNormals: readonly { readonly normal: Vector | null }[] = [
  { normal: null },
  { normal: [0, 0, 0] },
  { normal: [Infinity, 0, 1] },
  { normal: [0, NaN, 1] },
];
test.each(invalidNormals)("coincident points still report zero distance without a usable normal (%p)", ({ normal }) => {
  expect(readFeatures([point([1, 2, 3], [1, 0, 0]), point([1, 2, 3], normal)])).toEqual([
    { kind: "distance", value: 0 },
  ]);
});

test("skew edges measure between interior points and ignore the direction of the endpoints", () => {
  const first = edge([-2, 0, 0], [2, 0, 0]);
  const second = edge([1, 1, 3], [-1, -1, 3]);
  expect(readFeatures([first, second])).toEqual([
    { kind: "distance", value: 3 },
    { kind: "angle", value: 45 },
  ]);
});

test("nearly parallel edges still measure the gap at the interior closest pair", () => {
  const first = edge([-2, 0, 0], [2, 0, 0]);
  const second = edge([-2, -1e-8, 2e-12], [2, 1e-8, 2e-12]);
  expect(readFeatures([first, second])[0]).toEqual({ kind: "distance", value: 2e-12 });
});

test("a point outside an edge's trim measures to its endpoint, in either pick order", () => {
  const end = edge([0, 0, 0], [2, 0, 0]);
  const outside = point([5, 4, 0], [0, 0, 1]);
  const readings: readonly FeatureReading[] = [{ kind: "distance", value: 5 }];
  expect(readFeatures([outside, end])).toEqual(readings);
  expect(readFeatures([end, outside])).toEqual(readings);
});

test("a point beyond a triangular face's trim measures to its hypotenuse, not its plane", () => {
  const readings = readFeatures([point([3, 3, 2], [0, 0, 1]), face([flat])]);
  expect(readings.map(({ kind }) => kind)).toEqual(["distance"]);
  expect(readings[0]?.value).toBeCloseTo(Math.sqrt(6), 12);
});

test("the gap between a point and the interior of a face is perpendicular to the face", () => {
  expect(readFeatures([face([flat]), point([1, 1, 3])])).toEqual([{ kind: "distance", value: 3 }]);
});

test("a point in the unfilled gap of a triangle union does not touch the face", () => {
  const other: Triangle = [
    [8, 0, 0],
    [12, 0, 0],
    [8, 4, 0],
  ];
  expect(readFeatures([point([7, 0, 0]), face([flat, other])])).toEqual([{ kind: "distance", value: 1 }]);
});

test("an edge piercing a face interior has exactly zero distance", () => {
  const piercing = edge([1, 1, -2], [1, 1, 1]);
  expect(readFeatures([piercing, face([flat])])).toEqual([{ kind: "distance", value: 0 }]);
  expect(readFeatures([face([flat]), piercing])).toEqual([{ kind: "distance", value: 0 }]);
});

test("an edge crossing the plane outside the trim is separated from the face", () => {
  expect(readFeatures([edge([-2, 1, -1], [-2, 1, 1]), face([flat])])).toEqual([{ kind: "distance", value: 2 }]);
});

test("crossing coplanar edges meet exactly without sharing endpoints", () => {
  expect(readFeatures([edge([-2, -1, 0], [2, 1, 0]), edge([1, 2, 0], [-1, -2, 0])])[0]).toEqual({
    kind: "distance",
    value: 0,
  });
});

test("coplanar edge and face overlap even when both edge ends are outside", () => {
  expect(readFeatures([edge([-1, 1, 0], [4, 1, 0]), face([flat])])).toEqual([{ kind: "distance", value: 0 }]);
});

test("a tiny positive gap to a face is not treated as a coplanar overlap", () => {
  expect(readFeatures([edge([-1, 1, 1e-12], [4, 1, 1e-12]), face([flat])])).toEqual([
    { kind: "distance", value: 1e-12 },
  ]);
});

test("two coplanar faces can overlap without either containing a vertex of the other", () => {
  const up: Triangle = [
    [-3, -1, 0],
    [3, -1, 0],
    [0, 2, 0],
  ];
  const down: Triangle = [
    [-3, 1, 0],
    [3, 1, 0],
    [0, -2, 0],
  ];
  expect(readFeatures([face([up]), face([down], [0, 0, -1])])).toEqual([
    { kind: "distance", value: 0 },
    { kind: "angle", value: 0 },
  ]);
});

test("faces at right angles can meet through an interior, not only at boundaries", () => {
  const upright: Triangle = [
    [1, 1, -1],
    [1, 1, 1],
    [1, 2, 1],
  ];
  expect(readFeatures([face([flat]), face([upright], [1, 0, 0])])).toEqual([
    { kind: "distance", value: 0 },
    { kind: "angle", value: 90 },
  ]);
});

test("parallel tilted faces use the perpendicular gap between their projected interiors", () => {
  const tilted: Triangle = [
    [0, 0, 0],
    [4, 0, 4],
    [0, 4, 0],
  ];
  const above: Triangle = [
    [0, 0, 2],
    [4, 0, 6],
    [0, 4, 2],
  ];
  const readings = readFeatures([face([tilted], [-1, 0, 1]), face([above], [2, 0, -2])]);
  expect(readings.map(({ kind }) => kind)).toEqual(["distance", "angle"]);
  expect(readings[0]?.value).toBeCloseTo(Math.SQRT2, 12);
  expect(readings[1]?.value).toBe(0);
});

test("disjoint coplanar faces are separated by the gap between their trims", () => {
  const left: Triangle = [
    [-2, 1, 0],
    [-2, 2, 0],
    [-3, 1, 0],
  ];
  expect(readFeatures([face([left]), face([flat])])).toEqual([
    { kind: "distance", value: 2 },
    { kind: "angle", value: 0 },
  ]);
});

test("faces touching at one vertex have exactly zero distance", () => {
  const touching: Triangle = [
    [4, 0, 0],
    [5, 1, 0],
    [4, 1, 0],
  ];
  expect(readFeatures([face([flat]), face([touching])])).toEqual([
    { kind: "distance", value: 0 },
    { kind: "angle", value: 0 },
  ]);
});

test("a collapsed edge measures as a point without supplying a direction", () => {
  const collapsed = edge([1, 2, 0], [1, 2, 0]);
  expect(readFeatures([collapsed])).toEqual([{ kind: "length", value: 0 }]);
  expect(readFeatures([collapsed, edge([0, 0, 0], [3, 0, 0])])).toEqual([{ kind: "distance", value: 2 }]);
});

test("degenerate triangles measure as their remaining segments or points", () => {
  const collinear: Triangle = [
    [0, 0, 0],
    [3, 0, 0],
    [2, 0, 0],
  ];
  const repeated: Triangle = [
    [10, 0, 0],
    [10, 0, 0],
    [10, 0, 0],
  ];
  const degenerate = face([collinear, repeated], [0, 0, 0]);
  expect(readFeatures([degenerate])).toEqual([{ kind: "area", value: 0 }]);
  expect(readFeatures([degenerate, point([2, 2, 0])])).toEqual([{ kind: "distance", value: 2 }]);
  expect(readFeatures([degenerate, point([10, 0, 0])])).toEqual([{ kind: "distance", value: 0 }]);
});

test("an empty face has no finite distance to another pick", () => {
  expect(readFeatures([face([]), point([0, 0, 0])])).toEqual([]);
});

test("placement, rotation and nonuniform scaling have already been applied by the picker", () => {
  const transform: Transform = [
    [0, 2, 0],
    [0, 0, 3],
    [4, 0, 0],
    [1e9, -1e9, 100],
  ];
  const world = (p: Vector) => place(p, transform);
  const a = world(flat[0]);
  const b = world(flat[1]);
  const c = world(flat[2]);
  const placed = face([[a, b, c]], [1, 0, 0]);
  expect(readFeatures([placed])).toEqual([{ kind: "area", value: 48 }]);
  expect(readFeatures([edge(a, c)])).toEqual([{ kind: "length", value: 12 }]);
  expect(readFeatures([placed, point(world([1, 1, 2]))])).toEqual([{ kind: "distance", value: 8 }]);
});

test("the exact pair budget includes the final triangle pair", () => {
  const far: Triangle = [
    [0, 0, 10],
    [4, 0, 10],
    [0, 4, 10],
  ];
  const near: Triangle = [
    [0, 0, 2],
    [4, 0, 2],
    [0, 4, 2],
  ];
  const first = face(Array.from({ length: 64 }, () => flat));
  const second = face([...Array.from({ length: 63 }, () => far), near]);
  expect(readFeatures([first, second])).toEqual([
    { kind: "distance", value: 2 },
    { kind: "angle", value: 0 },
  ]);
});

test("over the pair budget distance is omitted before even testing a known contact, but the angle stays", () => {
  const upright: Triangle = [
    [1, 1, -1],
    [1, 1, 1],
    [1, 2, 1],
  ];
  const first = face(Array.from({ length: 65 }, () => flat));
  const second = face(
    Array.from({ length: 64 }, () => upright),
    [1, 0, 0],
  );
  expect(readFeatures([first, second])).toEqual([{ kind: "angle", value: 90 }]);
});
