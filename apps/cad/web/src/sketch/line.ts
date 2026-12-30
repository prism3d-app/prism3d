import type { Design } from "../design/design";
import { evaluate, type Values } from "../design/formula/evaluate";
import { parameterValues } from "../design/formula/parameters";
import { radialPoint } from "../engine/arc";
import type { ArcCurve, Flat, Plane, Profile } from "../engine/engine";
import { SAME } from "../engine/outline";
import { type LineCurve, usableLine } from "../engine/profile";
import { type LineRelation, readRelations } from "./relations";
import { type CornerRound, readRounds, roundedCurves } from "./round";
import { solveLines } from "./solve-lines";

export const LINE_CONSTRAINT_VERSION = 14;
export const lineConstraintFields = {
  driving: { kind: "choice", from: ["length", "angle", "both"], optional: true },
  axis: { kind: "choice", from: ["horizontal", "vertical"], optional: true },
} as const;

export type LineAxis = (typeof lineConstraintFields.axis.from)[number];
export type LineSegment<T> = {
  readonly id: string;
  readonly length: T;
  readonly angle: T;
  /** Omitted when neither input is driving. An exact direction alone does not imply an axis. */
  readonly driving?: (typeof lineConstraintFields.driving.from)[number];
  readonly axis?: LineAxis;
};

/** Check the source, not its value today: a formula could turn away from the axis on a later build. */
function invalidAxisAngle(axis: unknown, angle: unknown) {
  const horizontal = axis === "horizontal" && (angle === "0 deg" || angle === "180 deg");
  const vertical = axis === "vertical" && (angle === "90 deg" || angle === "-90 deg");
  return horizontal || vertical ? undefined : "angle";
}

export function invalidLineConstraint(segment: Readonly<Record<string, unknown>>) {
  const { kind, driving, axis, angle } = segment;
  if (kind !== undefined && kind !== "line")
    return Object.keys(lineConstraintFields).find((field) => Object.hasOwn(segment, field));
  if (axis === undefined) return undefined;
  if (driving !== undefined && driving !== "length") return "axis";
  return invalidAxisAngle(axis, angle);
}

/** The chain owns its first point. Every line ends where the next one starts. */
export type LineAt<T> = {
  readonly shape: "line";
  readonly plane: Plane;
  readonly x: T;
  readonly y: T;
  readonly segments: readonly LineSegment<T>[];
  readonly relations?: readonly LineRelation<T>[];
  /** Explicitly close the chain. This is the ID of the closing line if one is needed. */
  readonly close?: string;
  readonly rounds?: readonly CornerRound<T>[];
};

export type LineShape = Pick<LineAt<number>, "shape" | "plane" | "x" | "y"> &
  Pick<Profile, "open"> & { readonly curves: readonly (LineCurve | ArcCurve)[] };

export const MAX_LINE_SEGMENTS = 128;

export function lineEnd(from: Flat, length: number, angle: number): Flat | undefined {
  if (!(length > 0)) return undefined;
  const [dx, dy] = radialPoint([0, 0], length, angle);
  const to: Flat = [from[0] + dx, from[1] + dy];
  // A large translation can leave a usable edge but lose its dimension or direction.
  if (Math.hypot(to[0] - from[0] - dx, to[1] - from[1] - dy) > SAME) return undefined;
  return usableLine(from, to) ? to : undefined;
}

export function lineShape(input: LineAt<number>): LineShape | undefined {
  const { shape, plane, x, y, close, rounds } = input;
  if (input.segments.length > MAX_LINE_SEGMENTS) return undefined;
  const segments = solveLines(input.segments, input.relations);
  const curves = segments && lineCurves(segments, [x, y], close);
  if (!curves) return undefined;
  const open = close === undefined;
  const rounded = roundedCurves(curves, open, rounds);
  return rounded && { shape, plane, x, y, curves: rounded, ...(open && { open }) };
}

function lineCurves(segments: readonly LineSegment<number>[], start: Flat, close?: string) {
  const curves: LineCurve[] = [];
  let from = start;
  for (const { id, length, angle } of segments) {
    const to = lineEnd(from, length, angle);
    if (!to) return undefined;
    curves.push({ kind: "line", item: id, from, to });
    from = to;
  }
  // Exact length and angle can already bring the last point back to the start. Explicitly closing
  // that chain must not add a zero-length edge; retain the ID for a future rebuild that needs it.
  if (close !== undefined && Math.hypot(from[0] - start[0], from[1] - start[1]) >= SAME)
    curves.push({ kind: "line", item: close, from, to: start });
  return curves;
}

export function readLineSegment(segment: LineSegment<string>, values: Values): LineSegment<number> | undefined {
  if (invalidLineConstraint(segment)) return undefined;
  const length = evaluate(segment.length, "length", values);
  const angle = evaluate(segment.angle, "angle", values);
  return length.ok && angle.ok ? { ...segment, length: length.value, angle: angle.value } : undefined;
}

export function chainOrigin(input: Pick<LineAt<string>, "x" | "y">, design: Design) {
  const parameters = parameterValues(design.parameters);
  if (!parameters.ok) return undefined;
  const x = evaluate(input.x, "length", parameters.values);
  const y = evaluate(input.y, "length", parameters.values);
  return x.ok && y.ok ? { x: x.value, y: y.value, values: parameters.values } : undefined;
}

export function readLine(input: LineAt<string>, design: Design) {
  if (input.segments.length > MAX_LINE_SEGMENTS) return undefined;
  const origin = chainOrigin(input, design);
  if (!origin) return undefined;
  const { x, y, values } = origin;
  const segments: LineSegment<number>[] = [];
  for (const segment of input.segments) {
    const resolved = readLineSegment(segment, values);
    if (!resolved) return undefined;
    segments.push(resolved);
  }
  const rounds = readRounds(input.rounds, values);
  const relations = readRelations(input, values);
  return rounds && relations && lineShape({ ...input, x, y, segments, rounds, relations });
}
