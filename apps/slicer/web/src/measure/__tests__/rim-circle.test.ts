import { expect, test } from "bun:test";
import type { Transform, Vector } from "@prism3d/shared/viewport";
import { place } from "../../../../../../shared/web/src/viewport/geometry";
import { rimDiameter } from "../rim-circle";

const upright: Vector = [0, 0, 1];
const tilted: Vector = [16 / 25, -12 / 25, 3 / 5];
const tilt: Transform = [[3 / 5, 4 / 5, 0], [-12 / 25, 9 / 25, 4 / 5], tilted, [220, -170, 80]];

function atAngle(degrees: number, radius: number): Vector {
  const radians = (degrees * Math.PI) / 180;
  return [radius * Math.cos(radians), radius * Math.sin(radians), 0];
}

function circle(count: number, radius = 10): Vector[] {
  return Array.from({ length: count }, (_, i) => atAngle((i * 360) / count, radius));
}

test("a rim with twelve samples reports its diameter rather than a chord", () => {
  expect(rimDiameter(circle(12, 7), upright)).toBeCloseTo(14, 10);
});

test("eleven samples are too few even when evenly spaced around the whole rim", () => {
  expect(rimDiameter(circle(11), upright)).toBeNull();
});

test("uneven samples support a diameter when all angular gaps are small enough", () => {
  const loop = [0, 4, 9, 16, 37, 71, 109, 146, 193, 228, 262, 306, 343].map((angle) => atAngle(angle, 9));
  expect(rimDiameter(loop, upright)).toBeCloseTo(18, 10);
});

test("rotating the starting vertex and reversing the traversal preserve the diameter", () => {
  const loop = circle(17, 3.5);
  const shifted = [...loop.slice(5), ...loop.slice(0, 5)];
  expect(rimDiameter(shifted, upright)).toBeCloseTo(7, 10);
  expect(rimDiameter(shifted.reverse(), upright)).toBeCloseTo(7, 10);
});

test("a tilted, uniformly scaled rim reports world millimetres after a large translation", () => {
  const transform: Transform = [
    [9 / 5, 12 / 5, 0],
    [-36 / 25, 27 / 25, 12 / 5],
    [48 / 25, -36 / 25, 9 / 5],
    [1e9, -1e9, 100],
  ];
  const loop = circle(24, 3.5).map((point) => place(point, transform));
  expect(rimDiameter(loop, [-48 / 25, 36 / 25, -9 / 5])).toBeCloseTo(21, 6);
});

test("a tilted rim tolerates Float32 coordinate rounding", () => {
  const loop = circle(32, 7.25).map((point): Vector => {
    const [x, y, z] = place(point, tilt);
    return [Math.fround(x), Math.fround(y), Math.fround(z)];
  });
  expect(rimDiameter(loop, tilted)).toBeCloseTo(14.5, 4);
});

test("the fitted diameter uses all samples when their radii differ within tolerance", () => {
  const loop = Array.from({ length: 24 }, (_, i) => atAngle(i * 15, i % 2 ? 10.04 : 10));
  expect(rimDiameter(loop, upright)).toBeCloseTo(20.04, 3);
});

test("a gap of 49 degrees disqualifies a circular arc closed by a chord", () => {
  const arc = Array.from({ length: 24 }, (_, i) => atAngle((311 * i) / 23, 10));
  expect(rimDiameter(arc, upright)).toBeNull();
});

test("the gap check also rejects a chord in the middle of the ordered samples", () => {
  const arc = Array.from({ length: 24 }, (_, i) => atAngle((311 * i) / 23, 10));
  expect(rimDiameter([...arc.slice(12), ...arc.slice(0, 12)], upright)).toBeNull();
});

test("vertices along a straight closing chord do not make the arc circular", () => {
  const arc = Array.from({ length: 21 }, (_, i) => atAngle(30 + i * 15, 10));
  expect(rimDiameter([...arc, [5 * Math.sqrt(3), 0, 0]], upright)).toBeNull();
});

test("an ellipse exceeds the relative radial cap on a small rim", () => {
  const loop = circle(24, 1).map(([x, y]): Vector => [2.015 * x, 1.985 * y, 0]);
  expect(rimDiameter(loop, upright)).toBeNull();
});

test("an ellipse exceeds the absolute radial cap on a large rim", () => {
  const loop = circle(24, 1).map(([x, y]): Vector => [100.06 * x, 99.94 * y, 0]);
  expect(rimDiameter(loop, upright)).toBeNull();
});

test("a slot with two round ends and straight sides has no circle diameter", () => {
  const semicircle = (center: number, start: number) =>
    Array.from({ length: 13 }, (_, i): Vector => {
      const [x, y] = atAngle(start + i * 15, 4);
      return [center + x, y, 0];
    });
  expect(rimDiameter([...semicircle(3, -90), ...semicircle(-3, 90)], upright)).toBeNull();
});

test("a self-crossing traversal fails even with small gaps and perfectly circular vertices", () => {
  const loop = circle(24);
  expect(rimDiameter([...loop.slice(0, 6), ...loop.slice(6, 8).reverse(), ...loop.slice(8)], upright)).toBeNull();
});

test("a same-direction double wrap fails even with small gaps and no repeated vertices", () => {
  const loop = Array.from({ length: 25 }, (_, i) => atAngle((720 * i) / 25, 10));
  expect(rimDiameter(loop, upright)).toBeNull();
});

test("an interior zero-length edge disqualifies a rim", () => {
  const loop = circle(24);
  expect(rimDiameter([...loop.slice(0, 7), ...loop.slice(6)], upright)).toBeNull();
});

test("the input must not repeat the first vertex as its closing vertex", () => {
  expect(rimDiameter([...circle(24), atAngle(0, 10)], upright)).toBeNull();
});

test("a repeated nonadjacent coordinate disqualifies a rim", () => {
  const loop = circle(24);
  expect(rimDiameter([...loop, ...loop.slice(0, 7)], upright)).toBeNull();
});

test("collinear vertices have no circle diameter", () => {
  const loop = Array.from({ length: 16 }, (_, i): Vector => [i, i, 0]);
  expect(rimDiameter(loop, upright)).toBeNull();
});

test("a loop that projects to a point has no circle diameter", () => {
  const loop = Array.from({ length: 16 }, (_, i): Vector => [0, 0, i]);
  expect(rimDiameter(loop, upright)).toBeNull();
});

test("a loop that projects to a perfect circle can still be nonplanar", () => {
  const loop = circle(24, 10).map(([x, y], i): Vector => [x, y, i === 7 ? 0.002 : 0]);
  expect(rimDiameter(loop, upright)).toBeNull();
});

test("the plane must match the supplied normal", () => {
  expect(rimDiameter(circle(24), [0, 0.001, 1])).toBeNull();
});

test.each([NaN, Infinity, -Infinity])("a nonfinite vertex (%p) disqualifies a rim", (value) => {
  const loop = circle(24);
  loop[7] = [0, value, 0];
  expect(rimDiameter(loop, upright)).toBeNull();
});

const invalidNormals: readonly { readonly normal: Vector }[] = [
  { normal: [0, 0, 0] },
  { normal: [NaN, 0, 1] },
  { normal: [0, Infinity, 1] },
];
test.each(invalidNormals)("an unusable plane normal (%p) disqualifies a rim", ({ normal }) => {
  expect(rimDiameter(circle(24), normal)).toBeNull();
});
