import type { Mesh } from "@prism3d/shared/cad/result";

/** A box as the engine draws it: each face has four points of its own, so every corner is repeated three times. */
export function box([x, y, z]: readonly [number, number, number], [ox, oy, oz] = [0, 0, 0]): Mesh {
  // Corners of each face, anticlockwise seen from outside.
  const faces = [
    [0, 2, 3, 1], // bottom
    [4, 5, 7, 6], // top
    [0, 1, 5, 4], // front
    [2, 6, 7, 3], // back
    [0, 4, 6, 2], // left
    [1, 3, 7, 5], // right
  ];
  const corner = (index: number) => [
    (ox ?? 0) + (index & 1 ? x : 0),
    (oy ?? 0) + (index & 2 ? y : 0),
    (oz ?? 0) + (index & 4 ? z : 0),
  ];
  const points = faces.flatMap((face) => face.flatMap(corner));
  const triangles = faces.flatMap((_, face) => [0, 1, 2, 0, 2, 3].map((place) => face * 4 + place));
  return { points: new Float32Array(points), triangles: new Uint32Array(triangles) };
}

/** Size and enclosed volume, read from nothing but corner positions: nine numbers for each triangle. */
export function measure(corners: ArrayLike<number>) {
  const low = [Infinity, Infinity, Infinity];
  const high = [-Infinity, -Infinity, -Infinity];
  let volume = 0;
  for (let at = 0; at < corners.length; at += 9) {
    const [ax = 0, ay = 0, az = 0, bx = 0, by = 0, bz = 0, cx = 0, cy = 0, cz = 0] = Array.from(
      { length: 9 },
      (_, i) => corners[at + i],
    );
    volume += (ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx)) / 6;
    for (let i = 0; i < 9; i++) {
      const value = corners[at + i] ?? 0;
      low[i % 3] = Math.min(low[i % 3] ?? 0, value);
      high[i % 3] = Math.max(high[i % 3] ?? 0, value);
    }
  }
  return { size: high.map((value, axis) => value - (low[axis] ?? 0)), volume };
}

/** The nine numbers of each triangle of an indexed mesh. */
export function cornersOf({ points, triangles }: { points: ArrayLike<number>; triangles: ArrayLike<number> }) {
  return Array.from(triangles).flatMap((point) => [0, 1, 2].map((axis) => points[point * 3 + axis] ?? 0));
}
