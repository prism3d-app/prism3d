import { expect, test } from "bun:test";
import { bodyId, type Transform, type ViewBody } from "@prism3d/shared/viewport";
import type { PolygonMm } from "../catalog";
import { engineVolume, referenceVolume } from "../reference-volume";
import { volumeFit } from "../volume-fit";

function face(points: number[], transform?: Transform): ViewBody {
  return { id: bodyId("face"), geometry: { points: new Float32Array(points) }, ...(transform && { transform }) };
}

test("the stock footprint includes its boundary, but not outside XY, below the bed, or above Z", () => {
  const check = volumeFit(referenceVolume.volume);
  expect(check(face([0.5, 1, 0, 270.5, 1, 270.05, 0.5, 271, 0]))).toBe("inside");
  expect(check(face([0, 1, 0, 10, 1, 1, 1, 10, 0]))).toBe("outside");
  expect(check(face([1, 0, 0, 10, 1, 1, 1, 10, 0]))).toBe("outside");
  expect(check(face([1, 1, -0.01, 10, 1, 1, 1, 10, 0]))).toBe("outside");
  expect(check(face([271, 1, 0, 10, 1, 1, 1, 10, 0]))).toBe("outside");
  expect(check(face([1, 272, 0, 10, 1, 1, 1, 10, 0]))).toBe("outside");
  expect(check(face([1, 1, 270.06, 10, 1, 1, 1, 10, 0]))).toBe("outside");
  expect(check(face([]))).toBe("unverified");
  expect(check(face([NaN, 1, 0, 10, 1, 1, 1, 10, 0]))).toBe("unverified");
});

test("only used corners count and the current mirrored transform is applied", () => {
  const transform: Transform = [
    [-2, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
    [270.5, 10, 0],
  ];
  const original = face([0, 0, 0, 8, 0, 0, 0, 8, 0, -50_000, 0, 0], transform);
  const check = volumeFit(referenceVolume.volume);
  expect(check({ ...original, geometry: { ...original.geometry, triangles: new Uint32Array([0, 1, 2]) } })).toBe(
    "inside",
  );
  expect(check(face([-1, 0, 0, 8, 0, 0, 0, 8, 0], transform))).toBe("outside");
});

const square: PolygonMm = [
  [0, 0],
  [10, 0],
  [10, 10],
  [0, 10],
];
const notch: PolygonMm = [
  [0, 0],
  [10, 0],
  [10, 10],
  [7, 10],
  [7, 6],
  [3, 6],
  [3, 10],
  [0, 10],
];
const hole: PolygonMm = [
  [4, 4],
  [6, 4],
  [6, 6],
  [4, 6],
];

test("a concave footprint checks edges, not just vertices or the enclosing box", () => {
  const check = volumeFit({ outlineMm: notch, keepOutsMm: [], heightMm: 10 });
  expect(check(face([0, 10, 0, 10, 10, 0, 5, 2, 3]))).toBe("outside");
  expect(check(face([3, 10, 0, 3, 6, 0, 0, 7, 1]))).toBe("inside");
  expect(check(face([5, 9, 0, 3, 6, 0, 0, 7, 1]))).toBe("outside");
  expect(check(face([3, 5, 0, 3, 5, 1, 7, 5, 1]))).toBe("inside");
});

test("a face may touch a keep-out edge, but cannot cover or cross the excluded area", () => {
  const check = volumeFit({ outlineMm: square, keepOutsMm: [hole], heightMm: 10 });
  expect(check(face([0, 0, 0, 9, 0, 0, 5, 10, 1]))).toBe("outside");
  expect(check(face([0, 4, 0, 10, 4, 0, 5, 1, 1]))).toBe("inside");
  expect(check(face([4, 4, 0, 6, 4, 0, 5, 6, 1]))).toBe("outside");
  expect(check(face([2, 5, 0, 8, 5, 0, 8, 5, 5]))).toBe("outside");
});

test("only the supported engine tuple receives the U1 reference", () => {
  expect(engineVolume("Snapmaker U1", 400, "other")).toBe(referenceVolume);
  expect(engineVolume("Snapmaker U1", 400)).toBe(referenceVolume);
  expect(engineVolume("Snapmaker U1", 600)).toBeNull();
  expect(engineVolume("Snapmaker U1", 400, "prusa")).toBeNull();
  expect(engineVolume("Bambu Lab P1S", 400, "bambu_lab")).toBeNull();
});
