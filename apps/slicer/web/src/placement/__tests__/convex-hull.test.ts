import { expect, test } from "bun:test";
import type { Vector } from "@prism3d/shared/viewport";
import { IDENTITY } from "../../../../../../shared/web/src/viewport/geometry";
import { convexHull, frontFace } from "../convex-hull";
import { layFlat } from "../lay-flat";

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

test("a shallow curved roof still has a hull face the part can rest on", () => {
  const points: Vector[] = [];
  const coordinates: number[] = [];
  const indices: number[] = [];
  for (let i = 0; i <= 15; i++) {
    const z = 10 - 0.00003 * i * i;
    points.push([i, 0, z], [i, 10, z]);
    coordinates.push(i, 0, z, i, 10, z);
  }
  points.push([0, 0, 0], [15, 0, 0], [15, 10, 0], [0, 10, 0]);
  coordinates.push(0, 0, 0, 15, 0, 0, 15, 10, 0, 0, 10, 0);
  const roof = points.length - 4;
  for (let i = 0; i < 15; i++) {
    const a = i * 2;
    indices.push(a, a + 2, a + 1, a + 1, a + 2, a + 3);
  }
  indices.push(roof, roof + 1, roof + 2, roof, roof + 2, roof + 3);
  const hull = convexHull(points);
  const at: Vector = [28 / 3, 20 / 3, 0];
  const toward: Vector = [0, 0, 1];
  const picked = frontFace(hull.faces, { at, toward });
  const face = picked === undefined ? undefined : hull.faces[picked.index];
  if (!picked || !face) throw new Error("Expected the hull face under the roof pick");
  const anchor: Vector = [
    at[0] + toward[0] * picked.depth,
    at[1] + toward[1] * picked.depth,
    at[2] + toward[2] * picked.depth,
  ];
  const triangle = face.triangles[picked.triangle] ?? face.triangles[0];
  if (!triangle) throw new Error("Missing roof triangle");
  const result = layFlat({
    face: [triangle],
    anchor,
    bodies: [
      {
        geometry: { points: Float32Array.from(coordinates), triangles: Uint32Array.from(indices) },
        transform: IDENTITY,
      },
    ],
  });
  expect(result.status).toBe("ready");
});

test("a slightly tessellated flat side is one surface, not one face per triangle", () => {
  const points: Vector[] = [
    [0, 0, 0],
    [20, 0, 0],
    [20, 20, 0],
    [0, 20, 0],
  ];
  for (let i = 0; i <= 4; i++) {
    for (let j = 0; j <= 4; j++) {
      const interior = i > 0 && i < 4 && j > 0 && j < 4;
      points.push([i * 5, j * 5, 10 + (interior ? 0.05 : 0)]);
    }
  }
  expect(convexHull(points).faces.length).toBeLessThanOrEqual(6);
});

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
