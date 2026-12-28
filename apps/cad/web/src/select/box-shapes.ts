import type { Vector } from "@prism3d/shared/viewport";

/** Roundoff at a projected boundary, in CSS pixels. This is not pointer reach. */
export const SCREEN_SLACK = 1e-8;
/** Roundoff when comparing depths of tessellated parts, in millimetres. */
export const DEPTH_SLACK = 1e-7;

export interface Rect {
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
}

export interface Bounds extends Rect {
  readonly far: number;
  readonly near: number;
}

export type Piece = readonly Vector[];
export type Triangle = readonly [Vector, Vector, Vector];

export const inRect = ([x, y]: Vector, box: Rect) => box.left <= x && x <= box.right && box.top <= y && y <= box.bottom;

export const overlaps = (a: Rect, b: Rect) =>
  a.left <= b.right && b.left <= a.right && a.top <= b.bottom && b.top <= a.bottom;

export function boundsOf(piece: Piece): Bounds {
  let [left, right, top, bottom, far, near] = [Infinity, -Infinity, Infinity, -Infinity, Infinity, -Infinity];
  for (const [x, y, depth] of piece) {
    left = Math.min(left, x);
    right = Math.max(right, x);
    top = Math.min(top, y);
    bottom = Math.max(bottom, y);
    far = Math.min(far, depth);
    near = Math.max(near, depth);
  }
  return { left, right, top, bottom, far, near };
}

type Side = (point: Vector) => number;

function between(a: Vector, b: Vector, along: number): Vector {
  return [a[0] + (b[0] - a[0]) * along, a[1] + (b[1] - a[1]) * along, a[2] + (b[2] - a[2]) * along];
}

/** Clip a convex polygon (or a segment or point) to one closed half-plane. */
function clip(piece: Piece, side: Side): Piece {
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

/** The piece actually reached by a crossing box, with depth interpolated at every cut. */
export function inBox(piece: Piece, box: Rect): Piece {
  if (piece.every((point) => inRect(point, box))) return piece;
  const sides: readonly Side[] = [
    ([x]) => x - box.left,
    ([x]) => box.right - x,
    ([, y]) => y - box.top,
    ([, y]) => box.bottom - y,
  ];
  return sides.reduce(clip, piece);
}

const cross = (a: Vector, b: Vector, [x, y]: Vector) => (b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0]);
const length = (a: Vector, b: Vector) => Math.hypot(b[0] - a[0], b[1] - a[1]);

/** A triangle seen exactly from the side has no filled surface. */
function areaOf([a, b, c]: Triangle) {
  const area = cross(a, b, c);
  return Math.abs(area) > SCREEN_SLACK * Math.max(length(a, b), length(b, c), length(c, a)) ? area : 0;
}

export const hasSurface = (triangle: Triangle) => areaOf(triangle) !== 0;

/** A triangle hides what is both in its footprint and behind its affine depth plane. */
export function shadowOf(triangle: Triangle, winsTie: boolean): readonly Side[] {
  const area = areaOf(triangle);
  if (!area) return [];
  const [a, b, c] = triangle;
  const across = ((b[2] - a[2]) * (c[1] - a[1]) - (c[2] - a[2]) * (b[1] - a[1])) / area;
  const down = ((b[0] - a[0]) * (c[2] - a[2]) - (c[0] - a[0]) * (b[2] - a[2])) / area;
  const slack = winsTie ? DEPTH_SLACK : -DEPTH_SLACK;
  const behind: Side = ([x, y, depth]) => a[2] - depth + across * (x - a[0]) + down * (y - a[1]) + slack;
  const inside = (from: Vector, to: Vector): Side => {
    const scale = Math.sign(area) / length(from, to);
    return (point) => scale * cross(from, to, point) + SCREEN_SLACK;
  };
  return [behind, inside(a, b), inside(b, c), inside(c, a)];
}

/** Subtract a convex shadow. Each survivor is the portion rejected by its first failing plane. */
export function outsideShadow(piece: Piece, shadow: readonly Side[]): readonly Piece[] {
  const outside: Piece[] = [];
  let inside = piece;
  for (const side of shadow) {
    if (!inside.some((point) => side(point) < 0)) continue;
    // No interior was cut away. Keeping the original also avoids needless fragmentation
    // when a shadow's box overlaps a piece but its triangle doesn't.
    if (!inside.some((point) => side(point) > 0)) return [piece];
    outside.push(clip(inside, (point) => -side(point)));
    inside = clip(inside, side);
  }
  return outside;
}
