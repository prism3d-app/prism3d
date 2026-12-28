import type { Mesh } from "@prism3d/shared/cad/result";
import type { Vector } from "@prism3d/shared/viewport";
import type { PartReference } from "../design/references";
import type { BodyDrawing, Topology } from "../engine/engine";

/** What the page knows of the faces, edges and corners of a body it draws. */
export interface Parts extends Omit<BodyDrawing, "mesh"> {
  readonly topology: Topology;
}

/** A body in view. Without parts it is from the result saved in a file, and nothing on it can be picked. */
export interface Model {
  readonly id: string;
  readonly mesh: Mesh;
  readonly parts?: Parts | undefined;
  readonly isHidden: boolean;
}

/** Section keeps dot(normal, world) <= offset. Its visible caps occlude but have no selectable parts. */
export interface PickView {
  readonly clip?: { readonly normal: Vector; readonly offset: number };
  readonly caps?: readonly Mesh[];
}

export type PartKind = PartReference["kind"] | "body";

/** One body in view or a part of its topology. */
export interface Picked {
  readonly body: string;
  readonly kind: PartKind;
  /** Its place in the topology until the next build, or zero for the whole body. */
  readonly index: number;
}

export const wholeBody = (body: string): Picked => ({ body, kind: "body", index: 0 });

export const samePart = (a: Picked | undefined, b: Picked | undefined) =>
  a === b || (a !== undefined && a.body === b?.body && a.kind === b.kind && a.index === b.index);
