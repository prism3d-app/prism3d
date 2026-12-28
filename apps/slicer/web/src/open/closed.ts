import type { Mesh } from "@prism3d/shared/cad/result";

// Adjacent CAD faces have separate vertex arrays. Compare their positions, not the source indices.
// One millionth of a millimetre absorbs round-off on a periodic surface's seam.
function vertices(points: Float32Array) {
  const coordinate = (i: number) => Math.round((points[i] ?? 0) * 1_000_000);
  function compare(a: number, b: number) {
    for (let axis = 0; axis < 3; axis++) {
      const difference = coordinate(3 * a + axis) - coordinate(3 * b + axis);
      if (difference) return difference;
    }
    return 0;
  }
  const order = new Uint32Array(points.length / 3);
  for (let i = 0; i < order.length; i++) order[i] = i;
  order.sort(compare);
  const ids = new Uint32Array(order.length);
  let previous = order[0] ?? 0;
  let id = 0;
  for (const i of order) {
    if (compare(previous, i)) id++;
    ids[i] = id;
    previous = i;
  }
  return ids;
}

function directedEdges(triangles: Uint32Array, ids: Uint32Array) {
  const edges = new Float64Array(triangles.length);
  let used = 0;
  // With the import limit of three million points these integer pairs fit exactly in 53 bits.
  function edge(a: number, b: number) {
    const index = Math.min(a, b) * ids.length + Math.max(a, b);
    edges[used++] = index * 2 + Number(a > b);
  }
  for (let i = 0; i < triangles.length; i += 3) {
    const a = ids[triangles[i] ?? -1];
    const b = ids[triangles[i + 1] ?? -1];
    const c = ids[triangles[i + 2] ?? -1];
    if (a === undefined || b === undefined || c === undefined) return null;
    if (a === b || b === c || c === a) continue;
    edge(a, b);
    edge(b, c);
    edge(c, a);
  }
  return edges.subarray(0, used);
}

/** Every non-collapsed edge of a closed, oriented mesh has a twin in the opposite direction. */
export function closed({ points, triangles }: Mesh) {
  if (triangles.length % 3 || points.length % 3) return false;
  if (!points.every((n) => Math.abs(n) <= 10_000_000)) return false;
  const edges = directedEdges(triangles, vertices(points));
  if (!edges?.length) return false;
  edges.sort();
  for (let i = 0; i < edges.length; i += 2) {
    const forward = edges[i] ?? -1;
    if (forward % 2 || edges[i + 1] !== forward + 1) return false;
  }
  return true;
}
