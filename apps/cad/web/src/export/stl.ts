import type { Mesh } from "@prism3d/shared/cad/result";

const HEADER = 80;
const RECORD = 50;

function corner(points: Float32Array, point: number) {
  return [points[point * 3] ?? 0, points[point * 3 + 1] ?? 0, points[point * 3 + 2] ?? 0] as const;
}

/** Points outward for corners listed anticlockwise from outside. Zero when the triangle has no area. */
function normalOf(a: readonly number[], b: readonly number[], c: readonly number[]) {
  const [ux = 0, uy = 0, uz = 0] = [0, 1, 2].map((i) => (b[i] ?? 0) - (a[i] ?? 0));
  const [vx = 0, vy = 0, vz = 0] = [0, 1, 2].map((i) => (c[i] ?? 0) - (a[i] ?? 0));
  const normal = [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx];
  const length = Math.hypot(...normal);
  return length ? normal.map((value) => value / length) : [0, 0, 0];
}

/** Binary STL. The format has no unit and no names, so every mesh becomes one list of triangles. */
export function writeStl(meshes: readonly Mesh[]) {
  const count = meshes.reduce((sum, { triangles }) => sum + triangles.length / 3, 0);
  const bytes = new Uint8Array(HEADER + 4 + count * RECORD);
  // A header that began with "solid" would read as a text file.
  bytes.set(new TextEncoder().encode("Binary STL from Prism3D CAD"));
  const view = new DataView(bytes.buffer);
  view.setUint32(HEADER, count, true);
  let at = HEADER + 4;
  for (const { points, triangles } of meshes) {
    for (let triangle = 0; triangle < triangles.length; triangle += 3) {
      const corners = [0, 1, 2].map((i) => corner(points, triangles[triangle + i] ?? 0));
      const [a = [], b = [], c = []] = corners;
      for (const value of [...normalOf(a, b, c), ...corners.flat()]) {
        view.setFloat32(at, value, true);
        at += 4;
      }
      at += 2;
    }
  }
  return new Blob([bytes], { type: "model/stl" });
}
