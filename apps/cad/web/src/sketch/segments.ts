import { isRecord } from "@prism3d/shared/cad/shape";
import type { InputOf } from "../build/build-step";
import { invalidLineConstraint, lineConstraintFields, MAX_LINE_SEGMENTS } from "./line";
import { BEZIER_FIELDS, MAX_PATH_SEGMENTS, type PathSegment } from "./path";

const id = { kind: "item" } as const;
const length = { kind: "formula", of: "length" } as const;
const angle = { kind: "formula", of: "angle" } as const;
export const closeField = { ...id, optional: true } as const;

export const lineSegments = {
  kind: "list",
  of: { kind: "group", fields: { id, length, angle } },
  min: 1,
  max: MAX_LINE_SEGMENTS,
  optional: true,
} as const;

const pathItem = {
  id,
  kind: { kind: "choice", from: ["line", "arc"], optional: true },
  length: { ...length, optional: true },
  angle: { ...angle, optional: true },
  radius: { ...length, optional: true },
  start: { ...angle, optional: true },
  sweep: { ...angle, optional: true },
} as const;

export const pathSegments = {
  ...lineSegments,
  of: { kind: "group", fields: pathItem },
  max: MAX_PATH_SEGMENTS,
} as const;

const place = { ...length, optional: true } as const;
const curveItem = {
  ...pathItem,
  kind: { kind: "choice", from: ["line", "arc", "bezier"], optional: true },
  startHandleX: place,
  startHandleY: place,
  endHandleX: place,
  endHandleY: place,
  endX: place,
  endY: place,
} as const;

/** Sketch version 9 adds Bézier curves to a path. */
export const curveSegments = { ...pathSegments, of: { kind: "group", fields: curveItem } } as const;

export const constrainedSegments = {
  ...curveSegments,
  of: { kind: "group", fields: { ...curveItem, ...lineConstraintFields } },
} as const;

const expectedFields: Readonly<Record<string, readonly string[]>> = {
  line: ["kind", "length", "angle"],
  arc: ["kind", "radius", "start", "sweep"],
  bezier: ["kind", ...BEZIER_FIELDS],
};
const segmentFields = ["kind", "length", "angle", "radius", "start", "sweep", ...BEZIER_FIELDS] as const;

function wrongFields(segment: Record<string, unknown>, shape: "line" | "path") {
  const kind = segment["kind"];
  if (shape === "path" && typeof kind !== "string") return "kind";
  const expected = (shape === "path" && expectedFields[String(kind)]) || ["length", "angle"];
  return segmentFields.find((key) => Object.hasOwn(segment, key) !== expected.includes(key));
}

export function invalidSegments(segments: unknown, close: unknown, shape?: "line" | "path") {
  if (!Array.isArray(segments)) return "segments";
  const ids = new Set<string>();
  for (const [index, segment] of segments.entries()) {
    const field = invalidSegment(segment, ids, shape);
    if (field) return `segments.${index}.${field}`;
  }
  if (typeof close === "string" && ids.has(close)) return "close";
  return undefined;
}

function invalidSegment(segment: unknown, ids: Set<string>, shape: "line" | "path" | undefined) {
  if (!isRecord(segment)) return "id";
  const id: unknown = segment["id"];
  if (typeof id !== "string" || ids.has(id)) return "id";
  ids.add(id);
  return shape && (wrongFields(segment, shape) ?? invalidLineConstraint(segment));
}

/** A segment of any sketch version. Only version 9 and later can hold a Bézier curve. */
export type EvaluatedSegment = Omit<InputOf<typeof pathItem>, "kind"> & {
  readonly kind: InputOf<typeof curveItem>["kind"];
} & { readonly [Field in (typeof BEZIER_FIELDS)[number]]?: number | undefined };

export function resolvedLineSegment({ id, length, angle }: EvaluatedSegment) {
  return length === undefined || angle === undefined ? undefined : { id, length, angle };
}

export function resolvedPathSegment(segment: EvaluatedSegment): PathSegment<number> | undefined {
  const { id, kind, radius, start, sweep } = segment;
  if (kind === "line") {
    const line = resolvedLineSegment(segment);
    return line && { kind, ...line };
  }
  if (kind === "arc" && radius !== undefined && start !== undefined && sweep !== undefined) {
    return { id, kind, radius, start, sweep };
  }
  return kind === "bezier" ? resolvedBezier(segment) : undefined;
}

function resolvedBezier({ id, startHandleX, startHandleY, endHandleX, endHandleY, endX, endY }: EvaluatedSegment) {
  const places = [startHandleX, startHandleY, endHandleX, endHandleY, endX, endY];
  if (!places.every((place) => place !== undefined)) return undefined;
  const [a = 0, b = 0, c = 0, d = 0, x = 0, y = 0] = places;
  return {
    id,
    kind: "bezier",
    startHandleX: a,
    startHandleY: b,
    endHandleX: c,
    endHandleY: d,
    endX: x,
    endY: y,
  } as const;
}
