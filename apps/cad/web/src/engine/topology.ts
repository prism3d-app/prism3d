import type { FaceName } from "../design/names";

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
