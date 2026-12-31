import type { Vector } from "@prism3d/shared/viewport";
import type { Segment, Triangle } from "../measure/mesh-triangles";

export interface HullFace {
  readonly triangles: readonly Triangle[];
  readonly outline: readonly Segment[];
}

export interface HullModel {
  readonly faces: readonly HullFace[];
  readonly edges: readonly Segment[];
}

export interface HullTri {
  readonly v: readonly [number, number, number];
  readonly n: Vector;
  readonly d: number;
  readonly outside: number[];
  dead: boolean;
}

/** A vertex this close to a plane is on that plane, matching the seating tolerance. */
export const OUTSIDE_MM = 0.0001;
export const emptyHull: HullModel = { faces: [], edges: [] };

export function edgeKey(a: number, b: number) {
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

export function eachEdge(face: HullTri, visit: (u: number, v: number) => void) {
  const [a, b, c] = face.v;
  visit(a, b);
  visit(b, c);
  visit(c, a);
}
