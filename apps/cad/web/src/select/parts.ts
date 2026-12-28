import type { Mesh } from "@prism3d/shared/cad/result";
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

/** One face, edge or corner of a body in view. */
export interface Picked {
  readonly body: string;
  readonly kind: PartReference["kind"];
  /** Its place in the topology. It is only right until the body is built again. */
  readonly index: number;
}

export const samePart = (a: Picked | undefined, b: Picked | undefined) =>
  a === b || (a !== undefined && a.body === b?.body && a.kind === b.kind && a.index === b.index);
