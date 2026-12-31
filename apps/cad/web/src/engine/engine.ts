import type { Drawing, StepExchange, StepSolidResult } from "@prism3d/shared/cad/kernel";
import type { Mesh } from "@prism3d/shared/cad/result";
import type { FaceName } from "../design/names";
import type { StepInspection } from "../step/inspection";

/** x, y and z in millimetres. */
export type Point = readonly [number, number, number];

export interface Face {
  /** Where it came from. More than one when faces were merged. */
  readonly names: readonly FaceName[];
  readonly centre: Point;
}

export interface Edge {
  /** The two faces it lies between, by their place in the list. */
  readonly faces: readonly number[];
  /** The corners it ends at, by their place in the list. A full circle has none. */
  readonly corners: readonly number[];
  readonly centre: Point;
}

export interface Corner {
  /** The faces that meet there, by their place in the list. */
  readonly faces: readonly number[];
  readonly centre: Point;
}

/** What a body is made of. Places in these lists change with every rebuild, so they are never saved. */
export interface Topology {
  readonly faces: readonly Face[];
  readonly edges: readonly Edge[];
  readonly corners: readonly Corner[];
}

/** A solid the engine holds. It means nothing outside the engine that made it, and is never saved. */
export interface Body {
  readonly handle: number;
}

/** A pick by its current index in the body's topology. */
export interface MeasurePart {
  readonly body: Body;
  readonly kind: "face" | "edge" | "corner";
  readonly index: number;
}

export type Plane = "xy" | "xz" | "yz";
export type Flat = readonly [number, number];

/** Orthonormal, right-handed axes of a sketch on a planar face. */
export interface FaceFrame {
  readonly origin: Point;
  readonly right: Point;
  readonly up: Point;
  readonly normal: Point;
}

export interface FlatFace {
  /** Any point on the plane. */
  readonly point: Point;
  /** The outward normal of the solid, not the surface's unsigned direction. */
  readonly normal: Point;
}

/**
 * The exact shape of a straight or circular edge, in space. A part of a circle has its two ends and a place between
 * them, which says which way round it goes. Other kinds of edge have no such description.
 */
export type EdgeCurve =
  | { readonly kind: "line"; readonly from: Point; readonly to: Point }
  | {
      readonly kind: "circle";
      readonly centre: Point;
      readonly axis: Point;
      readonly radius: number;
      readonly ends?: readonly [from: Point, through: Point, to: Point];
    };

export type StraightEdge = Extract<EdgeCurve, { readonly kind: "line" }>;

/** A partial circle, in sketch coordinates. Angles are in radians; the sweep is signed. */
export interface ArcCurve {
  readonly kind: "arc";
  readonly item: string;
  readonly from: Flat;
  readonly to: Flat;
  readonly centre: Flat;
  readonly radius: number;
  readonly start: number;
  readonly sweep: number;
}

/** A cubic Bézier curve, in sketch coordinates. The handles are its two inner control points. */
export interface BezierCurve {
  readonly kind: "bezier";
  readonly item: string;
  readonly from: Flat;
  readonly to: Flat;
  readonly handles: readonly [Flat, Flat];
}

/** One curve of a sketch, with its ID there. Sizes are in millimetres. */
export type Curve =
  | { readonly item: string; readonly kind: "line"; readonly from: Flat; readonly to: Flat }
  | { readonly item: string; readonly kind: "circle"; readonly centre: Flat; readonly radius: number }
  | ArcCurve
  | BezierCurve;

/** A circle or ordered lines, arcs and Bézier curves on a plane. Only a simple closed outline can make a solid. */
export interface Profile {
  readonly plane: Plane;
  /** Overrides the origin plane's basis, using `plane` only as the orientation seed. */
  readonly frame?: FaceFrame;
  /** How far the plane is moved along its own direction from its origin. */
  readonly offset: number;
  readonly curves: readonly Curve[];
  /** An explicitly open chain stays open even when its endpoints coincide. */
  readonly open?: true;
}

/** What a face is like. A flat one looks along its normal, away from the body. */
export type FaceForm =
  { readonly kind: "flat"; readonly normal: Point } | { readonly kind: "hole" | "round" | "curved" };

/** How the edges of a body are drawn. The lists are in the order of the topology. */
export interface EdgeLines {
  /** x, y and z of both ends of each line. They lie on the triangles. */
  readonly points: Float32Array;
  /** Which lines belong to each edge. */
  readonly edges: readonly { readonly first: number; readonly count: number }[];
  /** The edges that each one runs on into without a bend. */
  readonly smooth: readonly (readonly number[])[];
  /** The exact shape of each edge that is straight or part of a circle. */
  readonly curves: readonly (EdgeCurve | undefined)[];
}

export interface BodyDrawing extends Drawing {
  readonly lines: EdgeLines;
  readonly forms: readonly FaceForm[];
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

/** How far triangles may stray from the exact surface: a distance in millimetres and an angle in radians. */
export interface MeshDetail {
  readonly linear: number;
  readonly angular: number;
}

type StepFailure = Exclude<StepSolidResult, { status: "ready" }>;
export type StepImport = { readonly status: "ready"; readonly bodies: readonly Body[] } | StepFailure;
export type InspectedStep = { readonly status: "ready"; readonly inspection: StepInspection } | StepFailure;

/**
 * Turns sizes into solids. Identified faces keep their names through later steps.
 * Each call makes new bodies and leaves those it was given as they were.
 */
export interface Engine {
  /** Inspect and keep the solids for a subsequent import of these same bytes in this engine. */
  inspectStep(exchange: StepExchange): InspectedStep;
  /** Placed solids, in immutable exchange traversal order. */
  importStep(step: string, source: Uint8Array): StepImport;
  /** Its faces are `start`, `end`, and `side` for each curve. */
  extrude(step: string, profile: Profile, distance: number): Body;
  /** Sweep in degrees about the directed line. A full turn has no start or end face. */
  revolve(step: string, profile: Profile, axis: StraightEdge, angle: number): Body;
  /** The bodies that are left, or none. */
  combine(how: "join" | "cut" | "keep", body: Body, tool: Body): readonly Body[];
  /**
   * Edges are given by their place in the topology. The new faces are `round` for each item, and `blend` where roundings
   * meet or carry on along a smooth edge.
   */
  round(step: string, body: Body, edges: readonly { item: string; edge: number }[], radius: number): Body;
  topology(body: Body): Topology;
  draw(body: Body, tolerance: number): BodyDrawing;
  /** Exact plane of this face in the body's topology, independent of the drawing. */
  flatFace(body: Body, index: number): FlatFace | undefined;
  /** Exact shape of this edge in the body's topology, only when it is straight or part of a circle. */
  edgeCurve(body: Body, edge: number): EdgeCurve | undefined;
  /** Length along the selected edge, in millimetres, or undefined if it cannot be measured. */
  edgeLength(body: Body, edge: number): number | undefined;
  /** Minimum distance between the selected parts, in millimetres, or undefined if it cannot be measured. */
  shortestDistance(first: MeasurePart, second: MeasurePart): number | undefined;
  /** Extents along X, Y and Z in millimetres, independent of the drawing. */
  bodySize(body: Body): Point | undefined;
  /** Conservative world-axis bounds of the exact solid, without tessellation. */
  bounds(body: Body): readonly [Point, Point];
  /** Area of the selected face within its boundaries, in square millimetres. */
  faceArea(part: MeasurePart): number | undefined;
  /** Radius in millimetres, only for cylindrical faces and circular edges. */
  radius(part: MeasurePart): number | undefined;
  /** Smaller angle in degrees, only between two straight edges or two flat faces. */
  angle(first: MeasurePart, second: MeasurePart): number | undefined;
  /** In cubic millimetres. */
  volume(body: Body): number;
  centre(body: Body): Point;
  /** Triangles of the exact solid for a file, in millimetres. Each face has points of its own. */
  mesh(body: Body, detail: MeshDetail): Mesh;
  /** The exact solids as STEP text, in millimetres. */
  step(bodies: readonly Body[]): string;
  release(body: Body): void;
}
