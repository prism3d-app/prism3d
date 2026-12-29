import type { BoundingBox } from "occt-wasm";
import type { Point } from "../engine/engine";

export type StepRefused = "damaged" | "too-large" | "failed" | "no-solids" | "unreadable" | "unsafe";

export interface StepInspection {
  readonly units: readonly string[];
  /** Overall extents of the placed solids, including gaps between them. */
  readonly sizeMm: Point;
  /** One entry per solid, in the same order as the bodies in the fixed step. */
  readonly names: readonly (string | null)[];
}

export type StepImportState = { readonly name: string } & (
  | { readonly phase: "reading" }
  | { readonly phase: "inspected"; readonly inspection: StepInspection }
  | { readonly phase: "refused"; readonly reason: StepRefused }
);

export class PlacedExtent {
  #min = [Infinity, Infinity, Infinity];
  #max = [-Infinity, -Infinity, -Infinity];

  add({ xmin, ymin, zmin, xmax, ymax, zmax }: BoundingBox) {
    this.#min = [xmin, ymin, zmin].map((value, axis) => Math.min(value, this.#min[axis] ?? Infinity));
    this.#max = [xmax, ymax, zmax].map((value, axis) => Math.max(value, this.#max[axis] ?? -Infinity));
  }

  size(): Point {
    const length = (axis: number) => (this.#max[axis] ?? -Infinity) - (this.#min[axis] ?? Infinity);
    return [length(0), length(1), length(2)];
  }
}
