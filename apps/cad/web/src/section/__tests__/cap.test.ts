import { expect, test } from "bun:test";
import type { Mesh } from "@prism3d/shared/cad/result";
import type { Vector } from "@prism3d/shared/viewport";
import { pyramid } from "../../package/__tests__/fixtures";
import { sectionCap } from "../cap";
import { assembled, coversXY, cube, outlineLength, prism, signedAreas, square, total } from "./geometry";

const normal: Vector = [0, 0, 1];
const middle = { normal, offset: 5 };

test("welds offset copies of face seams and uses indexed cap triangles", () => {
  const cap = sectionCap(prism(square(0, 0, 10), undefined, 0.000001), middle);
  if (!cap) throw new Error("Expected a cut across the four welded walls");
  expect(total(signedAreas(cap.mesh, normal))).toBeCloseTo(100, 4);
  expect(outlineLength(cap.outline)).toBeCloseTo(40, 4);
  expect(new Set(cap.mesh.triangles).size).toBeLessThan(cap.mesh.triangles.length);
});

test("fills a tube wall without filling its through-hole or outlining internal diagonals", () => {
  const cap = sectionCap(prism(square(0, 0, 10), square(2, 2, 6)), middle);
  if (!cap) throw new Error("Expected a cut across the tube wall");
  expect(total(signedAreas(cap.mesh, normal))).toBeCloseTo(64, 6);
  expect(coversXY(cap.mesh, 1, 5)).toBe(true);
  expect(coversXY(cap.mesh, 5, 5)).toBe(false);
  expect(outlineLength(cap.outline)).toBeCloseTo(64, 6);
});

test("fills a material island nested inside the void of a larger loop", () => {
  const cap = sectionCap(assembled(cube(4, 4, 2), prism(square(0, 0, 10), square(2, 2, 6))), middle);
  if (!cap) throw new Error("Expected a cut across both bodies");
  expect(total(signedAreas(cap.mesh, normal))).toBeCloseTo(68, 6);
  expect(coversXY(cap.mesh, 5, 5)).toBe(true);
  expect(coversXY(cap.mesh, 3, 5)).toBe(false);
});

test("preserves the missing corner of a concave outline", () => {
  const elbow = prism([
    [0, 0],
    [10, 0],
    [10, 4],
    [4, 4],
    [4, 10],
    [0, 10],
  ]);
  const cap = sectionCap(elbow, middle);
  if (!cap) throw new Error("Expected a cut across the L-shaped prism");
  expect(total(signedAreas(cap.mesh, normal))).toBeCloseTo(64, 6);
  expect(coversXY(cap.mesh, 8, 2)).toBe(true);
  expect(coversXY(cap.mesh, 2, 8)).toBe(true);
  expect(coversXY(cap.mesh, 8, 8)).toBe(false);
});

test("keeps disjoint material islands separate without making a bridge", () => {
  const cap = sectionCap(assembled(cube(), cube(20)), middle);
  if (!cap) throw new Error("Expected two sections");
  expect(total(signedAreas(cap.mesh, normal))).toBeCloseTo(200, 6);
  expect(coversXY(cap.mesh, 5, 5)).toBe(true);
  expect(coversXY(cap.mesh, 25, 5)).toBe(true);
  expect(coversXY(cap.mesh, 15, 5)).toBe(false);
  expect(outlineLength(cap.outline)).toBeCloseTo(80, 6);
});

test("places an oblique cap on the world plane and winds it toward the removed half", () => {
  const oblique: Vector = [-1 / 3, -2 / 3, -2 / 3];
  const cap = sectionCap(pyramid, { normal: oblique, offset: -2 });
  if (!cap) throw new Error("Expected the oblique triangular section");
  expect(signedAreas(cap.mesh, oblique)).toEqual([13.5]);
  for (const points of [cap.mesh.points, cap.outline]) {
    for (let i = 0; i < points.length; i += 3) {
      const [x, y, z] = points.subarray(i, i + 3);
      if (x === undefined || y === undefined || z === undefined) throw new Error("Missing a cap coordinate");
      expect(x + 2 * y + 2 * z).toBeCloseTo(6, 6);
    }
  }
});

test("includes an on-plane tessellation edge only once when its faces straddle the plane", () => {
  const axis = Math.SQRT1_2;
  const diagonal: Vector = [axis, axis, 0];
  const cap = sectionCap(cube(), { normal: diagonal, offset: 10 * axis });
  if (!cap) throw new Error("Expected a diagonal section through two vertical edges");
  expect(total(signedAreas(cap.mesh, diagonal))).toBeCloseTo(100 * Math.SQRT2, 6);
  expect(outlineLength(cap.outline)).toBeCloseTo(20 + 20 * Math.SQRT2, 6);
});

test.each([
  { normal, offset: -1 },
  { normal, offset: 11 },
  { normal, offset: 0 },
  { normal, offset: 10 },
  { normal: [Math.SQRT1_2, Math.SQRT1_2, 0], offset: 0 },
  { normal: [1 / Math.sqrt(3), 1 / Math.sqrt(3), 1 / Math.sqrt(3)], offset: 0 },
] satisfies readonly { normal: Vector; offset: number }[])("does not cap an outside or tangent plane (%j)", (plane) => {
  expect(sectionCap(cube(), plane)).toBeUndefined();
});

test("does not fill a coplanar face on a separate shell alongside a true cut", () => {
  const tangent = cube(20);
  tangent.points.forEach((value, index) => {
    if (index % 3 === 2) tangent.points[index] = value + 5;
  });
  const cap = sectionCap(assembled(cube(), tangent), middle);
  if (!cap) throw new Error("Expected a cap on only the first shell");
  expect(total(signedAreas(cap.mesh, normal))).toBeCloseTo(100, 6);
  expect(outlineLength(cap.outline)).toBeCloseTo(40, 6);
  expect(coversXY(cap.mesh, 25, 5)).toBe(false);
});

test("leaves the original buffers unchanged and recomputes without modifying the previous result", () => {
  const source = cube();
  const points = source.points.slice();
  const triangles = source.triangles.slice();
  const first = sectionCap(source, middle);
  const second = sectionCap(source, { ...middle, offset: 8 });
  if (!first || !second) throw new Error("Expected two sections at different heights");
  expect(source).toEqual({ points, triangles });
  expect(first.mesh.points.filter((_, index) => index % 3 === 2)).toEqual(new Float32Array(8).fill(5));
  expect(second.mesh.points.filter((_, index) => index % 3 === 2)).toEqual(new Float32Array(8).fill(8));
});

test("omits the entire cap if even one contour is open", () => {
  const { points, triangles } = cube();
  const open = { points, triangles: triangles.slice(3) };
  expect(sectionCap(assembled(open, cube(20)), middle)).toBeUndefined();
});

test("refuses point junctions and crossing contours rather than guessing at material", () => {
  expect(sectionCap(assembled(cube(), cube(10, 10)), middle)).toBeUndefined();
  expect(sectionCap(assembled(cube(), cube(5, 3)), middle)).toBeUndefined();
});

test("rejects non-finite coordinates, out-of-range indices, and incomplete triangles", () => {
  const input = cube();
  const nonfinite = input.points.slice();
  const outOfRange = input.triangles.slice();
  nonfinite[0] = NaN;
  outOfRange[0] = 1000;
  const invalid: readonly Mesh[] = [
    { ...input, points: nonfinite },
    { ...input, triangles: outOfRange },
    { ...input, triangles: input.triangles.slice(1) },
  ];
  for (const mesh of invalid) expect(sectionCap(mesh, middle)).toBeUndefined();
});

test("refuses a non-finite offset or an invalid normal without contaminating later cuts", () => {
  const input = cube();
  expect(sectionCap(input, { normal, offset: Infinity })).toBeUndefined();
  expect(sectionCap(input, { normal: [0, 0, 0], offset: 5 })).toBeUndefined();
  const cap = sectionCap(input, middle);
  if (!cap) throw new Error("Expected a cut after the invalid requests");
  expect(total(signedAreas(cap.mesh, normal))).toBeCloseTo(100, 6);
});

test("refuses excessive scan input and excessive contour work independently", () => {
  const input = cube();
  const oversize = new Float32Array(3_000_003);
  oversize.set(input.points);
  expect(sectionCap({ ...input, points: oversize }, middle)).toBeUndefined();
  const islands = Array.from({ length: 513 }, (_, i) => cube(i * 20));
  expect(sectionCap(assembled(...islands), middle)).toBeUndefined();
});
