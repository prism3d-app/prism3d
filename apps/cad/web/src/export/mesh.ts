import type { Mesh } from "@prism3d/shared/cad/result";

/** Each point once, and where every point of the mesh went. Adding zero makes -0 and 0 the same place. */
function joinedPoints(points: Float32Array) {
  const places = new Map<string, number>();
  const kept: number[] = [];
  const renamed = new Uint32Array(points.length / 3);
  for (let point = 0; point < renamed.length; point++) {
    const [x = 0, y = 0, z = 0] = points.subarray(point * 3, point * 3 + 3);
    const key = `${x + 0},${y + 0},${z + 0}`;
    const place = places.get(key) ?? kept.length / 3;
    if (place === kept.length / 3) {
      places.set(key, place);
      kept.push(x, y, z);
    }
    renamed[point] = place;
  }
  return { kept, renamed };
}

/** The engine repeats a point for every face that meets there. A file needs each point once to be one closed surface. */
export function welded({ points, triangles }: Mesh): Mesh {
  const { kept, renamed } = joinedPoints(points);
  const joined: number[] = [];
  for (let at = 0; at < triangles.length; at += 3) {
    const [a = 0, b = 0, c = 0] = [0, 1, 2].map((corner) => renamed[triangles[at + corner] ?? 0]);
    // A sliver whose corners met has no area and would leave a doubled edge.
    if (a !== b && b !== c && a !== c) joined.push(a, b, c);
  }
  return { points: new Float32Array(kept), triangles: new Uint32Array(joined) };
}

/** How each edge was walked: 1 or -1 for once, 0 for once each way, and NaN when a direction came twice. */
function walks(triangles: Uint32Array, count: number) {
  const edges = new Map<number, number>();
  for (let at = 0; at < triangles.length; at++) {
    const from = triangles[at] ?? 0;
    const to = triangles[at % 3 === 2 ? at - 2 : at + 1] ?? 0;
    const [key, way] = from < to ? [from * count + to, 1] : [to * count + from, -1];
    const seen = edges.get(key);
    edges.set(key, seen === undefined ? way : seen === -way ? 0 : Number.NaN);
  }
  return edges;
}

/** Whether the triangles close a volume: every edge is walked once in each direction. Expects a welded mesh. */
export function isWatertight({ points, triangles }: Mesh) {
  const edges = walks(triangles, points.length / 3);
  return edges.size > 0 && [...edges.values()].every((state) => state === 0);
}

/** The same surface in another unit. `perMillimetre` is how many of that unit make a millimetre. */
export function scaled(mesh: Mesh, perMillimetre: number): Mesh {
  if (perMillimetre === 1) return mesh;
  return { points: mesh.points.map((value) => value * perMillimetre), triangles: mesh.triangles };
}
