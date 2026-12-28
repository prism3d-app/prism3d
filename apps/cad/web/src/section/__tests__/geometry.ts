import type { Mesh } from "@prism3d/shared/cad/result";
import type { Vector } from "@prism3d/shared/viewport";

type Point2 = readonly [x: number, y: number];
type Triangle = readonly [Vector, Vector, Vector];

export const square = (x: number, y: number, size: number): readonly Point2[] => [
  [x, y],
  [x + size, y],
  [x + size, y + size],
  [x, y + size],
];

/** Faces have their own point indices, like an OCCT tessellation. */
export function prism(outer: readonly Point2[], hole?: readonly Point2[], seamShift = 0): Mesh {
  const points: number[] = [];
  const triangles: number[] = [];
  const face = (corners: readonly Vector[]) => {
    const base = points.length / 3;
    const dx = seamShift * (base % 5);
    for (const [x, y, z] of corners) points.push(x + dx, y, z);
    for (let i = 2; i < corners.length; i++) triangles.push(base, base + i - 1, base + i);
  };
  const wall = (a: Point2, b: Point2) =>
    face([
      [...a, 0],
      [...b, 0],
      [...b, 10],
      [...a, 10],
    ]);
  const end = (corners: readonly Point2[]) => {
    face(corners.map(([x, y]): Vector => [x, y, 10]));
    face(corners.toReversed().map(([x, y]): Vector => [x, y, 0]));
  };
  outer.forEach((a, i) => {
    const next = (i + 1) % outer.length;
    const b = outer[next];
    if (!b) throw new Error("Missing outer corner");
    wall(a, b);
    const c = hole?.[i];
    const d = hole?.[next];
    if (c && d) {
      wall(d, c);
      end([a, b, d, c]);
    }
  });
  if (!hole) end(outer);
  return { points: new Float32Array(points), triangles: new Uint32Array(triangles) };
}

export const cube = (x = 0, y = 0, size = 10) => prism(square(x, y, size));

export function assembled(...meshes: readonly Mesh[]): Mesh {
  const points: number[] = [];
  const triangles: number[] = [];
  for (const mesh of meshes) {
    const base = points.length / 3;
    for (const index of mesh.triangles) triangles.push(base + index);
    for (const coordinate of mesh.points) points.push(coordinate);
  }
  return { points: new Float32Array(points), triangles: new Uint32Array(triangles) };
}

function pointAt(points: Float32Array, corner: number): Vector {
  const i = corner * 3;
  const x = points[i];
  const y = points[i + 1];
  const z = points[i + 2];
  if (x === undefined || y === undefined || z === undefined) throw new Error("Missing point");
  return [x, y, z];
}

function* faces({ points, triangles }: Mesh): Generator<Triangle> {
  for (let i = 0; i < triangles.length; i += 3) {
    const at = (offset: number) => pointAt(points, triangles[i + offset] ?? -1);
    yield [at(0), at(1), at(2)];
  }
}

export function signedAreas(mesh: Mesh, [nx, ny, nz]: Vector) {
  return Array.from(faces(mesh), ([[ax, ay, az], [bx, by, bz], [cx, cy, cz]]) => {
    const ux = bx - ax;
    const uy = by - ay;
    const uz = bz - az;
    const vx = cx - ax;
    const vy = cy - ay;
    const vz = cz - az;
    return ((uy * vz - uz * vy) * nx + (uz * vx - ux * vz) * ny + (ux * vy - uy * vx) * nz) / 2;
  });
}

export const total = (values: readonly number[]) => values.reduce((sum, value) => sum + value, 0);

export function coversXY(mesh: Mesh, x: number, y: number) {
  const side = ([ax, ay]: Vector, [bx, by]: Vector) => (bx - ax) * (y - ay) - (by - ay) * (x - ax);
  for (const [a, b, c] of faces(mesh)) {
    if (side(a, b) >= 0 && side(b, c) >= 0 && side(c, a) >= 0) return true;
  }
  return false;
}

export function outlineLength(outline: Float32Array) {
  let length = 0;
  for (let vertex = 0; vertex < outline.length / 3; vertex += 2) {
    const [x, y, z] = pointAt(outline, vertex);
    const [a, b, c] = pointAt(outline, vertex + 1);
    length += Math.hypot(x - a, y - b, z - c);
  }
  return length;
}
