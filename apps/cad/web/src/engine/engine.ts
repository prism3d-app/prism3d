import type { Mesh } from "../package/result";
import type { Point, Topology } from "./topology";

/** A solid the engine holds. It means nothing outside the engine that made it, and is never saved. */
export interface Body {
  readonly handle: number;
}

export type Plane = "xy" | "xz" | "yz";
type Flat = readonly [number, number];

/** One line or circle of a sketch, with its ID there. Sizes are in millimetres. */
export type Curve =
  | { readonly item: string; readonly kind: "line"; readonly from: Flat; readonly to: Flat }
  | { readonly item: string; readonly kind: "circle"; readonly centre: Flat; readonly radius: number };

/** One closed outline on a plane: a circle, or lines in order that each start where the last one ended. */
export interface Profile {
  readonly plane: Plane;
  /** How far the plane is moved along its own direction. */
  readonly offset: number;
  readonly curves: readonly Curve[];
}

export interface Drawing {
  readonly mesh: Mesh;
  /** Which triangles belong to which face, by its place in the topology. */
  readonly faces: readonly { readonly face: number; readonly first: number; readonly count: number }[];
}

export type FailureReason =
  /** The shape cannot be made, such as a rounding that is larger than the part. */
  | "impossible"
  /** The engine ran out of memory. It has to be started again. */
  | "memory";

/** Why a step made nothing. The step fails, and the design keeps it. */
export class EngineFailure extends Error {
  constructor(
    readonly reason: FailureReason,
    /** The items of the step at fault, when the engine knows. */
    readonly items: readonly string[] = [],
    options?: ErrorOptions,
  ) {
    super(reason, options);
  }
}

/**
 * Turns sizes into solids. Every face it returns has the name of the step that made it, through every later step. Each
 * call makes new bodies and leaves those it was given as they were.
 */
export interface Engine {
  /** Its faces are `start`, `end`, and `side` for each curve. */
  extrude(step: string, profile: Profile, distance: number): Body;
  /** The bodies that are left, or none. */
  combine(how: "join" | "cut" | "keep", body: Body, tool: Body): readonly Body[];
  /**
   * Edges are given by their place in the topology. The new faces are `round` for each item, and `blend` where roundings
   * meet or carry on along a smooth edge.
   */
  round(step: string, body: Body, edges: readonly { item: string; edge: number }[], radius: number): Body;
  topology(body: Body): Topology;
  draw(body: Body, tolerance: number): Drawing;
  /** In cubic millimetres. */
  volume(body: Body): number;
  centre(body: Body): Point;
  release(body: Body): void;
}
