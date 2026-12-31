import type { Bounds, Geometry } from "@prism3d/shared/viewport";
import { unionBounds } from "../../../../../shared/web/src/viewport/geometry";
import type { SightLine } from "./mesh-intersection";
import { cornerCount, cornerOffset } from "./mesh-triangles";

// Contiguous chunks cost one pass and roughly 4,000 boxes at the render limit, with no sort or triangle copies.
export const CHUNK_CORNERS = 512 * 3;

interface MeshChunks {
  readonly bounds: Bounds;
  readonly chunks: readonly Bounds[];
  readonly end: number;
}

// Viewport geometry is immutable and shared by copies. Cache spatial data across placement snapshots.
const cache = new WeakMap<Geometry, MeshChunks>();

export function chunksFor(geometry: Geometry): MeshChunks | undefined {
  const cached = cache.get(geometry);
  if (cached) return cached;
  const end = cornerCount(geometry);
  const chunks: Bounds[] = [];
  let bounds: Bounds | undefined;
  for (let start = 0; start < end; start += CHUNK_CORNERS) {
    const chunk = chunkBounds(geometry, start, Math.min(start + CHUNK_CORNERS, end));
    chunks.push(chunk);
    bounds = bounds ? unionBounds(bounds, chunk) : chunk;
  }
  if (!bounds) return;
  const mesh = { bounds, chunks, end };
  cache.set(geometry, mesh);
  return mesh;
}

function chunkBounds({ points, triangles }: Geometry, start: number, end: number): Bounds {
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  for (let corner = start; corner < end; corner++) {
    const i = cornerOffset(triangles, corner);
    const x = points[i] ?? NaN;
    const y = points[i + 1] ?? NaN;
    const z = points[i + 2] ?? NaN;
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    minZ = Math.min(minZ, z);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
    maxZ = Math.max(maxZ, z);
  }
  return [
    [minX, minY, minZ],
    [maxX, maxY, maxZ],
  ];
}

const AXES = [0, 1, 2] as const;

/** Is there any point on the line in the box at or in front of the best hit so far? */
export function reachesBox({ at, toward }: SightLine, [min, max]: Bounds, from: number): boolean {
  let until = Infinity;
  for (const axis of AXES) {
    const origin = at[axis];
    const direction = toward[axis];
    // Roundoff in the broadphase must not discard triangles on a box boundary.
    const margin = 16 * Number.EPSILON * Math.max(1, Math.abs(origin), Math.abs(min[axis]), Math.abs(max[axis]));
    const low = min[axis] - origin - margin;
    const high = max[axis] - origin + margin;
    if (direction === 0) {
      if (low > 0 || high < 0) return false;
      continue;
    }
    const a = low / direction;
    const b = high / direction;
    from = Math.max(from, Math.min(a, b));
    until = Math.min(until, Math.max(a, b));
    if (from > until) return false;
  }
  return true;
}
