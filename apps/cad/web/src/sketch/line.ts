import type { Design } from "../design/design";
import { evaluate } from "../design/formula/evaluate";
import { parameterValues } from "../design/formula/parameters";
import type { ArcCurve, Flat, Plane, Profile } from "../engine/engine";
import { SAME } from "../engine/outline";
import { type LineCurve, usableLine } from "../engine/profile";
import { type CornerRound, readRounds, roundedCurves } from "./round";

export type LineSegment<T> = { readonly id: string; readonly length: T; readonly angle: T };

/** The chain owns its first point. Every line ends where the next one starts. */
export type LineAt<T> = {
  readonly shape: "line";
  readonly plane: Plane;
  readonly x: T;
  readonly y: T;
  readonly segments: readonly LineSegment<T>[];
  /** Explicitly close the chain. This is the ID of the closing line if one is needed. */
  readonly close?: string;
  readonly rounds?: readonly CornerRound<T>[];
};

export type LineShape = Pick<LineAt<number>, "shape" | "plane" | "x" | "y"> &
  Pick<Profile, "open"> & { readonly curves: readonly (LineCurve | ArcCurve)[] };

export const MAX_LINE_SEGMENTS = 128;
const cardinals: readonly Flat[] = [
  [1, 0],
  [0, 1],
  [-1, 0],
  [0, -1],
];

export function lineEnd(from: Flat, length: number, angle: number): Flat | undefined {
  if (!(length > 0)) return undefined;
  const degrees = angle % 360;
  const radians = (degrees * Math.PI) / 180;
  // Cardinal directions are exact when the person typed them; do not infer them from a pointer pick.
  const cardinal = degrees % 90 === 0 ? cardinals.at(degrees / 90) : undefined;
  const [dx, dy] = cardinal ?? [Math.cos(radians), Math.sin(radians)];
  const to: Flat = [from[0] + length * dx, from[1] + length * dy];
  return usableLine(from, to) ? to : undefined;
}

export function lineShape({ shape, plane, x, y, segments, close, rounds }: LineAt<number>): LineShape | undefined {
  const start: Flat = [x, y];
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
  if (close !== undefined && Math.hypot(from[0] - x, from[1] - y) >= SAME)
    curves.push({ kind: "line", item: close, from, to: start });
  const open = close === undefined;
  const rounded = roundedCurves(curves, open, rounds);
  return rounded && { shape, plane, x, y, curves: rounded, ...(open && { open }) };
}

export function readLine(input: LineAt<string>, design: Design) {
  const parameters = parameterValues(design.parameters);
  if (!parameters.ok) return undefined;
  const x = evaluate(input.x, "length", parameters.values);
  const y = evaluate(input.y, "length", parameters.values);
  if (!x.ok || !y.ok) return undefined;
  const segments: LineSegment<number>[] = [];
  for (const segment of input.segments) {
    const length = evaluate(segment.length, "length", parameters.values);
    const angle = evaluate(segment.angle, "angle", parameters.values);
    if (!length.ok || !angle.ok) return undefined;
    segments.push({ id: segment.id, length: length.value, angle: angle.value });
  }
  const rounds = readRounds(input.rounds, parameters.values);
  return rounds && lineShape({ ...input, x: x.value, y: y.value, segments, rounds });
}
