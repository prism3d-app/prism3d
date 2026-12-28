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

// Edges that touch more than two faces can still balance. Sorting puts all forward
// uses of an edge together before its backward uses, not in alternating pairs.
function balanced(edges: Float64Array) {
  edges.sort();
  let next = 0;
  while (next < edges.length) {
    const start = next;
    const forward = edges[start] ?? -1;
    if (forward % 2) return false;
    while (edges[next] === forward) next++;
    const middle = next;
    while (edges[next] === forward + 1) next++;
    if (middle - start !== next - middle) return false;
  }
  return true;
}

/** Null means no usable mesh. An unbalanced mesh can still be opened with a warning. */
export function closed({ points, triangles }: Mesh) {
  if (triangles.length % 3 || points.length % 3) return null;
  if (!points.every((n) => Math.abs(n) <= 10_000_000)) return null;
  const edges = directedEdges(triangles, vertices(points));
  return edges?.length ? balanced(edges) : null;
}
