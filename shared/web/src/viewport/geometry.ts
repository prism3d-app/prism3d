declare const viewportBodyId: unique symbol;

/** Stable within the app's open model; never a triangle or topology index. */
export type BodyId = string & { readonly [viewportBodyId]: true };

export function bodyId(value: string): BodyId {
  // The brand keeps app IDs distinct from labels and other strings; the owner supplies identity.
  return value as BodyId;
}

export type Vector = readonly [x: number, y: number, z: number];
export type Bounds = readonly [min: Vector, max: Vector];
/** Three linear columns followed by translation. Coordinates are right-handed, Z up, in mm. */
export type Transform = readonly [x: Vector, y: Vector, z: Vector, origin: Vector];

export interface Geometry {
  readonly points: Float32Array;
  /** Omit for triangle soup: every three points form a triangle. */
  readonly triangles?: Uint32Array;
  /** When set, consecutive pairs of points form independent unlit lines. */
  readonly lines?: true;
}

export interface ViewBody {
  readonly id: BodyId;
  /** Immutable draw data. Reuse the same object for unchanged geometry or multiple instances. */
  readonly geometry: Geometry;
  readonly transform?: Transform;
  readonly visible?: boolean;
  readonly highlighted?: boolean;
  /** Draw this solid see-through without changing other bodies. */
  readonly translucent?: boolean;
  /** Draw this half-open segment interval of line geometry, without changing its bounds or upload. */
  readonly lineRange?: readonly [start: number, end: number];
  /** RGB channels in [0, 1]. */
  readonly color?: Vector;
}

/** A line or a dot over the bodies. It is hidden only by what is in front of it. */
export interface Stroke {
  /** Consecutive pairs of points in mm, each the ends of a line. A pair at one place is a dot. */
  readonly points: Float32Array;
  readonly color: Vector;
  /** CSS pixels. */
  readonly width: number;
  /** The length of each dash and gap, in CSS pixels. */
  readonly dash?: number;
}

/** A see-through color over some triangles of a visible body that has no transform. */
export interface Tint {
  readonly geometry: Geometry;
  readonly first: number;
  readonly count: number;
  readonly color: Vector;
  readonly opacity: number;
}

/** Drawn over the bodies without affecting Fit. The owner submits strokes only for what should be visible. */
export interface Marks {
  readonly strokes: readonly Stroke[];
  readonly tints: readonly Tint[];
}

export const NO_MARKS: Marks = { strokes: [], tints: [] };

export const IDENTITY: Transform = [
  [1, 0, 0],
  [0, 1, 0],
  [0, 0, 1],
  [0, 0, 0],
];

export function dot([x, y, z]: Vector, [a, b, c]: Vector) {
  return x * a + y * b + z * c;
}

export function subtract([x, y, z]: Vector, [a, b, c]: Vector): Vector {
  return [x - a, y - b, z - c];
}

export function unionBounds([low, high]: Bounds, [min, max]: Bounds): Bounds {
  return [
    [Math.min(low[0], min[0]), Math.min(low[1], min[1]), Math.min(low[2], min[2])],
    [Math.max(high[0], max[0]), Math.max(high[1], max[1]), Math.max(high[2], max[2])],
  ];
}

export function center([[x, y, z], [a, b, c]]: Bounds): Vector {
  return [(x + a) / 2, (y + b) / 2, (z + c) / 2];
}

export function corners([[x, y, z], [a, b, c]]: Bounds): Vector[] {
  return [
    [x, y, z],
    [x, y, c],
    [x, b, z],
    [x, b, c],
    [a, y, z],
    [a, y, c],
    [a, b, z],
    [a, b, c],
  ];
}

function primitiveCount({ points, triangles, lines }: Geometry) {
  const vertices = points.length / 3;
  if (lines) return !triangles && Number.isInteger(vertices) && vertices % 2 === 0 ? vertices / 2 : 0;
  const indices = triangles?.length ?? vertices;
  if (!Number.isInteger(vertices) || indices % 3 !== 0 || triangles?.some((index) => index >= vertices)) return 0;
  return indices / 3;
}

export function boundsOf(geometry: Geometry): Bounds | null {
  const { points } = geometry;
  if (!primitiveCount(geometry)) return null;
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (const axis of [0, 1, 2] as const) {
    for (let i = axis; i < points.length; i += 3) {
      const value = points[i] ?? NaN;
      if (!Number.isFinite(value)) return null;
      min[axis] = Math.min(min[axis], value);
      max[axis] = Math.max(max[axis], value);
    }
  }
  return [min, max];
}

export function place([x, y, z]: Vector, [a, b, c, origin]: Transform): Vector {
  return [
    origin[0] + x * a[0] + y * b[0] + z * c[0],
    origin[1] + x * a[1] + y * b[1] + z * c[1],
    origin[2] + x * a[2] + y * b[2] + z * c[2],
  ];
}
