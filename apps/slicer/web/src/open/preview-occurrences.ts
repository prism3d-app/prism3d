import { type Bounds, bodyId, type Geometry, type Transform, type ViewBody } from "@prism3d/shared/viewport";
import type { Point } from "../import/settings";
import { composePlacement } from "../placement/affine";
import type { PartRef } from "./part-membership";
import type { Occurrence } from "./source-parts";

const zero: Point = [0, 0];
export type Draw = {
  readonly body: ViewBody;
  readonly bounds: Bounds | null;
  readonly part?: PartRef;
  readonly name: string | null;
};

export function plateTransform(matrix: readonly number[], [x, y]: Point, correction?: Transform): Transform {
  const [a = 1, b = 0, c = 0, d = 0, e = 1, f = 0, g = 0, h = 0, i = 1, u = 0, v = 0, w = 0] = matrix;
  const base: Transform = [
    [a, b, c],
    [d, e, f],
    [g, h, i],
    [u - x, v - y, w],
  ];
  return correction ? composePlacement(correction, base) : base;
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
    bounds: null,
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
    yield {
      ...(origin && { part: ref }),
      name,
      body: {
        id: bodyId(`${prefix}3mf:${ref.index}:${leaf}`),
        geometry: draw,
        transform: plateTransform(matrix, offset, correction),
      },
      bounds: correction ? null : shiftedBounds(bounds, offset),
    };
  }
}

function bodyPrefix({ source, copy }: PartRef) {
  const origin = source === 0 ? "" : `source:${source}:`;
  return copy === undefined ? origin : `copy:${copy}:${origin}`;
}

export function* drawParts(parts: Iterable<Occurrence>): Iterable<Draw> {
  const geometry = new Map<Geometry, Geometry>();
  for (const part of parts) {
    const prefix = bodyPrefix(part.ref);
    if (part.kind === "mesh") yield meshDraw(part, prefix);
    else yield* assemblyDraw(part, prefix, geometry);
  }
}
