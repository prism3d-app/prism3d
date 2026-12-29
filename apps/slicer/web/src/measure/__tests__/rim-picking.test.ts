import { expect, test } from "bun:test";
import { bodyId, type Sight, type Vector, type ViewBody } from "@prism3d/shared/viewport";
import type { OutlineSegment } from "../planar-region";
import { rimLoops } from "../rim-loops";
import { surfacePicker } from "../surface";

const scale = 5;
const top: Sight = {
  scale,
  toward: [0, 0, 1],
  place: ([x, y, z]) => [x * scale, y * scale, z],
  under: (x, y) => [x / scale, y / scale, 0],
};

function annulus(innerRadius = 4): ViewBody {
  const count = 48;
  const ring = (radius: number) =>
    Array.from({ length: count }, (_, i) => {
      const theta = (i * 2 * Math.PI) / count;
      return [radius * Math.cos(theta), radius * Math.sin(theta), 0];
    }).flat();
  const triangles = Array.from({ length: count }, (_, i) => {
    const next = (i + 1) % count;
    return [i, next, count + i, next, count + next, count + i];
  }).flat();
  return {
    id: bodyId("ring"),
    geometry: {
      points: new Float32Array([...ring(10), ...ring(innerRadius)]),
      triangles: new Uint32Array(triangles),
    },
    transform: [
      [0, 2, 0],
      [-2, 0, 0],
      [0, 0, 1],
      [30, 40, 2],
    ],
  };
}

function at(bodies: readonly ViewBody[], x: number, y: number) {
  const picker = surfacePicker(bodies);
  if (picker.status !== "ready") throw new Error("Expected a pickable mesh");
  return picker.pickRim(top, { x: x * scale, y: y * scale });
}

test("the nearest complete rim is highlighted and measured in placed millimetres", () => {
  const ring = annulus();
  const inner = at([ring], 21.2, 40);
  const outer = at([ring], 49.2, 40);
  expect(inner?.diameterMm).toBeCloseTo(16, 4);
  expect(outer?.diameterMm).toBeCloseTo(40, 4);
  expect(inner?.outline).toHaveLength(48);
  const distances = inner?.outline.flat().map(([x, y, z]) => Math.hypot(x - 30, y - 40, z - 2)) ?? [];
  expect(distances.every((radius) => Math.abs(radius - 8) < 0.0001)).toBe(true);
  expect(at([ring], 43.5, 40)).toBeNull(); // A click far from either rim does not select an arbitrary loop.
});

test("a placement that turns circles into ellipses does not get a diameter", () => {
  const oval = {
    ...annulus(),
    transform: [
      [0, 2, 0],
      [-1, 0, 0],
      [0, 0, 1],
      [30, 40, 2],
    ] as const,
  };
  expect(at([oval], 20.8, 40)).toBeNull();
});

test("a visible click cannot pick a circular rim hidden at the snap", () => {
  const cover: ViewBody = {
    id: bodyId("cover"),
    geometry: { points: new Float32Array([49.6, 39, 6, 51, 40, 6, 49.6, 41, 6]) },
  };
  expect(at([annulus(), cover], 49.2, 40)).toBeNull();
});

test("a click equally close to two rims does not pick either one", () => {
  // The inner snap is a vertex while the outer snap is on a chord.
  const halfSector = Math.PI / 48;
  const mid = 49 + Math.cos(halfSector) / (1 + Math.cos(halfSector));
  expect(at([annulus(9.5)], mid, 40)).toBeNull();
});

const a: Vector = [0, 0, 0];
const b: Vector = [3, 0, 0];
const c: Vector = [0, 4, 0];
const side = (a: Vector, b: Vector): OutlineSegment => ({ ends: [[...a], [...b]], neighbor: null, sharp: true });

test("loop assembly joins matching endpoints, not gaps or branches", () => {
  const triangle = [side(a, b), side(b, c), side(c, a)];
  expect(rimLoops(triangle)).toEqual([{ vertices: [a, b, c], segments: triangle }]);
  expect(rimLoops(triangle.slice(0, 2))).toEqual([]);
  expect(rimLoops([...triangle, side(b, [3, 4, 0])])).toEqual([]);
});
