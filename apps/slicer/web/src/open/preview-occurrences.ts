import { type Bounds, bodyId, boundsOf, type Geometry, type Transform, type ViewBody } from "@prism3d/shared/viewport";
import type { Point } from "../import/settings";
import { composePlacement, correctedBounds } from "../placement/affine";
import type { PartRef } from "./part-membership";
import type { Occurrence } from "./source-parts";

const zero: Point = [0, 0];
export type Draw = {
  readonly body: ViewBody;
  readonly bounds: Bounds | null;
  readonly part?: PartRef;
  readonly name: string | null;
};

function transform(matrix: readonly number[], [x, y]: Point): Transform {
  const [a = 1, b = 0, c = 0, d = 0, e = 1, f = 0, g = 0, h = 0, i = 1, u = 0, v = 0, w = 0] = matrix;
  return [
    [a, b, c],
    [d, e, f],
    [g, h, i],
    [u - x, v - y, w],
  ];
}

function shiftedBounds(
  { lower, upper }: { readonly lower: readonly number[]; readonly upper: readonly number[] },
  [x, y]: Point,
): Bounds {
  return [
    [(lower[0] ?? 0) - x, (lower[1] ?? 0) - y, lower[2] ?? 0],
    [(upper[0] ?? 0) - x, (upper[1] ?? 0) - y, upper[2] ?? 0],
  ];
}

function meshDraw({ id, mesh, correction, ref, name }: Extract<Occurrence, { kind: "mesh" }>, prefix: string): Draw {
  return {
    part: ref,
    name,
    body: { id: bodyId(prefix + id), geometry: mesh, ...(correction && { transform: correction }) },
    bounds: correction ? correctedBounds(boundsOf(mesh), correction) : null,
  };
}

function* assemblyDraw(
  { item, origin, correction, ref, name }: Extract<Occurrence, { kind: "3mf" }>,
  prefix: string,
  geometry: Map<Geometry, Geometry>,
): Iterable<Draw> {
  // An untouched plate may lack a verified origin. Only those views may fall back to global coordinates.
  const offset = origin ?? zero;
  for (const [leaf, { mesh, matrix, bounds }] of item.parts.entries()) {
    const draw = geometry.get(mesh) ?? { points: mesh.points, triangles: mesh.triangles };
    geometry.set(mesh, draw);
    const base = transform(matrix, offset);
    yield {
      ...(origin && { part: ref }),
      name,
      body: {
        id: bodyId(`${prefix}3mf:${ref.index}:${leaf}`),
        geometry: draw,
        transform: correction ? composePlacement(correction, base) : base,
      },
      bounds: correctedBounds(shiftedBounds(bounds, offset), correction),
    };
  }
}

export function* drawParts(parts: Iterable<Occurrence>): Iterable<Draw> {
  const geometry = new Map<Geometry, Geometry>();
  for (const part of parts) {
    const { source } = part.ref;
    const prefix = source === 0 ? "" : `source:${source}:`;
    if (part.kind === "mesh") yield meshDraw(part, prefix);
    else yield* assemblyDraw(part, prefix, geometry);
  }
}
