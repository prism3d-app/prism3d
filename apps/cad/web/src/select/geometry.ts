import type { Vector } from "@prism3d/shared/viewport";
import type { PickView } from "./parts";

/** Roundoff when comparing depths of tessellated parts, in millimetres. */
export const DEPTH_SLACK = 1e-7;

export type Side = (point: Vector) => number;
export type Piece = readonly Vector[];

/** The signed amount by which a world-space point is inside the kept half-space. */
export function sectionSide(clip: PickView["clip"]): Side | undefined {
  if (!clip) return undefined;
  const {
    normal: [a, b, c],
    offset,
  } = clip;
  return ([x, y, z]) => offset - (a * x + b * y + c * z);
}

export const pointAt = (points: Float32Array | Float64Array, at: number): Vector => [
  points[at] ?? 0,
  points[at + 1] ?? 0,
  points[at + 2] ?? 0,
];

function between([x, y, z]: Vector, [a, b, c]: Vector, fraction: number): Vector {
  return [x + (a - x) * fraction, y + (b - y) * fraction, z + (c - z) * fraction];
}

/** Clip a convex polygon (or a segment or point) to one closed half-plane. */
export function clipPiece(piece: Piece, side: Side): Piece {
  let previous = piece.at(piece.length > 2 ? -1 : 0);
  if (!previous) return [];
  let before = side(previous);
  const kept: Vector[] = [];
  for (const point of piece) {
    const after = side(point);
    if (before * after < 0) kept.push(between(previous, point, before / (before - after)));
    if (after >= 0) kept.push(point);
    before = after;
    previous = point;
  }
  return kept;
}
