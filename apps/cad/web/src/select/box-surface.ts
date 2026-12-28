import type { Mesh } from "@prism3d/shared/cad/result";
import type { Sight } from "@prism3d/shared/viewport";
import {
  type Bounds,
  boundsOf,
  outsideShadow,
  overlaps,
  type Rect,
  SCREEN_SLACK,
  shadowOf,
  type Triangle,
} from "./box-shapes";
import { clipPiece, DEPTH_SLACK, type Piece, pointAt, type Side } from "./geometry";

/** Consecutive triangles from the tessellator are generally near one another. */
const TRIANGLES_PER_LEAF = 32;
/** Bound occlusion work by visited groups/triangles and vertices passed to shadow clipping. */
const OCCLUSION_STEPS = 1_000_000;
/** Keep individual shadows from splitting a single primitive into too many fragments. */
const MAX_FRAGMENTS = 64;

export interface TriangleRange {
  readonly first: number;
  readonly end: number;
}

interface Group extends TriangleRange {
  readonly bounds: Bounds;
  readonly children?: readonly [Group, Group];
}

function project(points: Float32Array, sight: Sight) {
  const projected = new Float64Array(points.length);
  for (let at = 0; at < points.length; at += 3) {
    const [x, y, depth] = sight.place(pointAt(points, at));
    projected[at] = x;
    projected[at + 1] = y;
    projected[at + 2] = depth;
  }
  return projected;
}

function enclosing(a: Bounds, b: Bounds): Bounds {
  return {
    left: Math.min(a.left, b.left),
    top: Math.min(a.top, b.top),
    right: Math.max(a.right, b.right),
    bottom: Math.max(a.bottom, b.bottom),
    far: Math.min(a.far, b.far),
    near: Math.max(a.near, b.near),
  };
}

export class ProjectedMesh {
  readonly #points;
  readonly #corners;
  #root: Group | undefined;

  constructor(
    private readonly mesh: Mesh,
    private readonly sight: Sight,
    private readonly section?: Side,
  ) {
    this.#points = project(mesh.points, sight);
    this.#corners = mesh.triangles;
  }

  get size() {
    return this.#corners.length / 3;
  }

  #index(at: number) {
    return (this.#corners[at] ?? 0) * 3;
  }

  pieceAt(at: number): Piece {
    const [a, b, c] = [this.#index(at * 3), this.#index(at * 3 + 1), this.#index(at * 3 + 2)];
    const section = this.section;
    if (section) {
      const world = [pointAt(this.mesh.points, a), pointAt(this.mesh.points, b), pointAt(this.mesh.points, c)];
      if (world.some((point) => section(point) < 0)) return clipPiece(world, section).map(this.sight.place);
    }
    return [pointAt(this.#points, a), pointAt(this.#points, b), pointAt(this.#points, c)];
  }

  /** A cut triangle can become a quad. Both pieces still belong to the original triangle's face. */
  *trianglesAt(at: number): Generator<Triangle> {
    const [a, b, c, d] = this.pieceAt(at);
    if (a && b && c) yield [a, b, c];
    if (a && c && d) yield [a, c, d];
  }

  get groups(): Group {
    this.#root ??= this.#group(0, this.size);
    return this.#root;
  }

  *inBox(range: TriangleRange, box: Rect, group = this.groups): Generator<Triangle> {
    const first = Math.max(group.first, range.first);
    const end = Math.min(group.end, range.end);
    if (first >= end || !overlaps(group.bounds, box)) return;
    if (group.children) {
      for (const child of group.children) yield* this.inBox(range, box, child);
      return;
    }
    for (let at = first; at < end; at += 1) {
      for (const triangle of this.trianglesAt(at)) if (overlaps(boundsOf(triangle), box)) yield triangle;
    }
  }

  #leaf(first: number, end: number): Bounds {
    let [left, right, top, bottom, far, near] = [Infinity, -Infinity, Infinity, -Infinity, Infinity, -Infinity];
    for (let at = first * 3; at < end * 3; at += 1) {
      const index = (this.#corners[at] ?? 0) * 3;
      const x = this.#points[index] ?? 0;
      const y = this.#points[index + 1] ?? 0;
      const depth = this.#points[index + 2] ?? 0;
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y);
      far = Math.min(far, depth);
      near = Math.max(near, depth);
    }
    return { left, right, top, bottom, far, near };
  }

  #group(first: number, end: number): Group {
    if (end - first <= TRIANGLES_PER_LEAF) return { first, end, bounds: this.#leaf(first, end) };
    const middle = Math.floor((first + end) / 2);
    const a = this.#group(first, middle);
    const b = this.#group(middle, end);
    return {
      first,
      end,
      bounds: enclosing(a.bounds, b.bounds),
      children: a.bounds.near > b.bounds.near ? [a, b] : [b, a],
    };
  }
}

interface Shadows {
  readonly region: Bounds;
  readonly winsTie: boolean;
  /** A surface of the part being picked cannot hide that part from selection. */
  readonly skip?: TriangleRange;
}

const skips = (query: Shadows, first: number, end: number) =>
  query.skip !== undefined && query.skip.first <= first && end <= query.skip.end;

/** In the renderer, later triangles win a depth tie; edges and corners still lie on their own faces. */
const winsTieAt = (query: Shadows, end: number) => query.winsTie || (query.skip !== undefined && end > query.skip.end);

function shadowQuery(region: Bounds, at: number, owner: number, skip: TriangleRange | undefined): Shadows {
  return at === owner && skip ? { region, winsTie: false, skip } : { region, winsTie: at > owner };
}

function mayHide(bounds: Bounds, region: Bounds, winsTie: boolean) {
  const nearest = region.far + (winsTie ? -DEPTH_SLACK : DEPTH_SLACK);
  return bounds.near >= nearest && overlaps(bounds, region);
}

/** All opaque meshes participate, even when only edges or corners can be picked. */
export class BoxSurfaces {
  #remaining = OCCLUSION_STEPS;

  constructor(private readonly meshes: readonly ProjectedMesh[]) {}

  get exhausted() {
    return this.#remaining <= 0;
  }

  #spend(steps: number) {
    this.#remaining -= steps;
    return !this.exhausted;
  }

  /** Work only on the piece in the box, so exposure elsewhere never makes a part eligible. */
  sees(piece: Piece, owner: number, skip?: TriangleRange): boolean {
    if (!piece.length || this.exhausted) return false;
    const bounds = boundsOf(piece);
    const region = {
      ...bounds,
      left: bounds.left - SCREEN_SLACK,
      right: bounds.right + SCREEN_SLACK,
      top: bounds.top - SCREEN_SLACK,
      bottom: bounds.bottom + SCREEN_SLACK,
    };
    let survivors: readonly Piece[] = [piece];
    for (const mask of this.#occluders(region, owner, skip)) {
      if (!this.#spend(survivors.reduce((vertices, fragment) => vertices + fragment.length, 0))) return false;
      survivors = survivors.flatMap((fragment) => outsideShadow(fragment, mask));
      if (!survivors.length || survivors.length > MAX_FRAGMENTS) return false;
    }
    // If the search was cut short, the remaining fragments may still be hidden.
    return !this.exhausted;
  }

  *#occluders(region: Bounds, owner: number, skip: TriangleRange | undefined) {
    for (let at = this.meshes.length - 1; at >= 0; at -= 1) {
      if (!this.#spend(1)) return;
      const mesh = this.meshes[at];
      if (!mesh?.size) continue;
      const query = shadowQuery(region, at, owner, skip);
      if (skips(query, 0, mesh.size)) continue;
      yield* this.#shadows(mesh, mesh.groups, query);
    }
  }

  *#shadows(mesh: ProjectedMesh, group: Group, query: Shadows): Generator<ReturnType<typeof shadowOf>> {
    if (!this.#spend(1) || skips(query, group.first, group.end)) return;
    if (!mayHide(group.bounds, query.region, winsTieAt(query, group.end))) return;
    if (!group.children) return yield* this.#leafShadows(mesh, group, query);
    for (const child of group.children) yield* this.#shadows(mesh, child, query);
  }

  *#leafShadows(mesh: ProjectedMesh, group: Group, query: Shadows): Generator<ReturnType<typeof shadowOf>> {
    for (let at = group.first; at < group.end && this.#spend(1); at += 1) {
      if (skips(query, at, at + 1)) continue;
      const winsTie = winsTieAt(query, at + 1);
      for (const triangle of mesh.trianglesAt(at)) {
        if (!mayHide(boundsOf(triangle), query.region, winsTie)) continue;
        const mask = shadowOf(triangle, winsTie);
        if (mask.length) yield mask;
      }
    }
  }
}
