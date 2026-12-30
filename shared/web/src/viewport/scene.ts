import { type Bounds, boundsOf, corners, type Geometry, IDENTITY, place, type ViewBody } from "./geometry";

// Covers the supported 2 million-facet STL (72 MB of non-indexed positions). Additional instances
// don't spend geometry bytes twice, but still cost triangles to draw.
const MAX_DRAW_BYTES = 96 * 1024 * 1024;
const MAX_VISIBLE_TRIANGLES = 2_000_000;
// Independent lines take six floats per segment. Keep visible line buffers within 6 MB.
const MAX_VISIBLE_LINES = 250_000;
const MAX_BODIES = 2_048;

export type SceneResult = "ready" | "invalid" | "too-large";

function meshBytes({ points, triangles }: Geometry) {
  return points.byteLength + (triangles?.byteLength ?? 0);
}

function meshTriangles({ points, triangles }: Geometry) {
  return (triangles?.length ?? points.length / 3) / 3;
}

function withinBudget(bytes: number, triangles: number, segments: number) {
  return bytes <= MAX_DRAW_BYTES && triangles <= MAX_VISIBLE_TRIANGLES && segments <= MAX_VISIBLE_LINES;
}

/** Owners can check a draw snapshot before copying buffers across a worker boundary. */
export function fitsScene(bodies: readonly Pick<ViewBody, "geometry" | "visible">[]) {
  if (bodies.length > MAX_BODIES) return false;
  const seen = new Set<Geometry>();
  let bytes = 0;
  let triangles = 0;
  let segments = 0;
  for (const { geometry, visible } of bodies) {
    if (!seen.has(geometry)) {
      seen.add(geometry);
      bytes += meshBytes(geometry);
    }
    if (visible !== false) {
      if (geometry.lines) segments += geometry.points.length / 6;
      else triangles += meshTriangles(geometry);
    }
    if (!withinBudget(bytes, triangles, segments)) return false;
  }
  return true;
}

export interface DrawBody extends ViewBody {
  readonly matrix: Float32Array;
}

function include(box: Bounds | null, points: ReturnType<typeof corners>): Bounds {
  const axis = (i: 0 | 1 | 2) => points.map((point) => point[i]);
  return [
    [
      Math.min(box?.[0][0] ?? Infinity, ...axis(0)),
      Math.min(box?.[0][1] ?? Infinity, ...axis(1)),
      Math.min(box?.[0][2] ?? Infinity, ...axis(2)),
    ],
    [
      Math.max(box?.[1][0] ?? -Infinity, ...axis(0)),
      Math.max(box?.[1][1] ?? -Infinity, ...axis(1)),
      Math.max(box?.[1][2] ?? -Infinity, ...axis(2)),
    ],
  ];
}

function modelMatrix(transform: typeof IDENTITY) {
  const matrix = new Float32Array(transform.flat());
  return matrix.every(Number.isFinite) ? matrix.subarray(0, 9) : null;
}

function boundedLineRange(lineRange: NonNullable<ViewBody["lineRange"]>, segments: number) {
  if (!Array.isArray(lineRange) || lineRange.length !== 2) return false;
  const [start, end] = lineRange;
  return Number.isInteger(start) && Number.isInteger(end) && 0 <= start && start <= end && end <= segments;
}

function validLineRange({ geometry, lineRange }: ViewBody) {
  return (
    lineRange === undefined || (geometry.lines === true && boundedLineRange(lineRange, geometry.points.length / 6))
  );
}

function validBodies(bodies: readonly ViewBody[]) {
  const ids = new Set(bodies.map(({ id }) => id));
  return ids.size === bodies.length && bodies.every((body) => body.id.length > 0 && validLineRange(body));
}

const tintable = (bodies: readonly ViewBody[]) =>
  new Set(bodies.flatMap(({ geometry, transform }) => (transform ? [] : [geometry])));

/** Keeps only render snapshots, not model state. A refused snapshot leaves the last good view intact. */
export class Scene {
  readonly #boxes = new WeakMap<Geometry, Bounds>();
  #visible: readonly DrawBody[] = [];
  #retained: ReadonlySet<Geometry> = new Set();
  #tintable: ReadonlySet<Geometry> = new Set();
  #bounds: Bounds | null = null;

  get visible() {
    return this.#visible;
  }

  get bounds() {
    return this.#bounds;
  }

  get retained() {
    return this.#retained;
  }

  get tintable() {
    return this.#tintable;
  }

  replace(bodies: readonly ViewBody[]): SceneResult {
    if (!fitsScene(bodies)) return "too-large";
    if (!validBodies(bodies)) return "invalid";
    const visible: DrawBody[] = [];
    let bounds: Bounds | null = null;
    for (const body of bodies) {
      const { geometry, transform = IDENTITY } = body;
      const box = this.#boxes.get(geometry) ?? boundsOf(geometry);
      const matrix = modelMatrix(transform);
      if (!box || !matrix) return "invalid";
      this.#boxes.set(geometry, box);
      if (body.visible === false) continue;
      bounds = include(
        bounds,
        corners(box).map((point) => place(point, transform)),
      );
      visible.push({ ...body, matrix });
    }
    this.#visible = visible;
    this.#retained = new Set(bodies.map(({ geometry }) => geometry));
    this.#tintable = tintable(visible);
    this.#bounds = bounds;
    return "ready";
  }
}
