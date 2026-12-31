import { expect, test } from "bun:test";
import type { Vector } from "@prism3d/shared/viewport";
import { convexHull } from "../convex-hull";

const cube: Vector[] = [
  [0, 0, 0],
  [2, 0, 0],
  [2, 2, 0],
  [0, 2, 0],
  [0, 0, 2],
  [2, 0, 2],
  [2, 2, 2],
  [0, 2, 2],
];

function signature(points: readonly Vector[]) {
  return convexHull(points)
    .faces.map((face) =>
      face.outline
        .map(([a, b]) => {
          const left = a.join(",");
          const right = b.join(",");
          return left < right ? `${left}|${right}` : `${right}|${left}`;
        })
        .sort()
        .join("/"),
    )
    .sort()
    .join(";");
}

test("a cube is six faces and an interior or coplanar point does not add one", () => {
  const faces = convexHull(cube).faces;
  expect(faces).toHaveLength(6);
  expect(faces.map((face) => [face.outline.length, face.triangles.length])).toEqual([
    [4, 2],
    [4, 2],
    [4, 2],
    [4, 2],
    [4, 2],
    [4, 2],
  ]);
  const hull = signature(cube);
  expect(signature([...cube, [1, 1, 1]])).toBe(hull);
  expect(signature([...cube, [1, 1, 0]])).toBe(hull);
  expect(signature([...cube].reverse())).toBe(hull);
});

test("a flat square is one face and a collinear set has none", () => {
  const square = convexHull([
    [0, 0, 1],
    [3, 0, 1],
    [3, 3, 1],
    [0, 3, 1],
    [1, 1, 1],
  ]);
  expect(square.faces).toHaveLength(1);
  expect(square.faces[0]?.outline).toHaveLength(4);
  expect(
    convexHull([
      [0, 0, 0],
      [1, 0, 0],
      [2, 0, 0],
    ]).faces,
  ).toHaveLength(0);
});
