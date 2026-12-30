import type { Design } from "../design/design";
import { evaluate, type Values } from "../design/formula/evaluate";
import { parameterValues } from "../design/formula/parameters";
import { arcCurve, radialPoint } from "../engine/arc";
import type { ArcCurve, Flat, Plane, Profile } from "../engine/engine";
import { SAME } from "../engine/outline";
import { type LineCurve, usableLine } from "../engine/profile";
import { type LineSegment, lineEnd, MAX_LINE_SEGMENTS } from "./line";
import { type CornerRound, readRounds, roundedCurves } from "./round";

type ArcSegment<T> = {
  readonly kind: "arc";
  readonly id: string;
  readonly radius: T;
  readonly start: T;
  readonly sweep: T;
};
export type PathSegment<T> = (LineSegment<T> & { readonly kind: "line" }) | ArcSegment<T>;

export type PathAt<T> = {
  readonly shape: "path";
  readonly plane: Plane;
  /** The first line's start or the first arc's centre, in the sketch plane. */
  readonly x: T;
  readonly y: T;
  readonly segments: readonly PathSegment<T>[];
  /** Explicitly close the path. This is the ID of the closing line if one is needed. */
  readonly close?: string;
  readonly rounds?: readonly CornerRound<T>[];
};

type PathCurve = LineCurve | ArcCurve;
export type PathShape = Pick<PathAt<number>, "shape" | "plane" | "x" | "y"> &
  Pick<Profile, "open"> & { readonly curves: readonly PathCurve[] };

export const MAX_PATH_SEGMENTS = MAX_LINE_SEGMENTS;

const gap = (a: Flat, b: Flat) => Math.hypot(a[0] - b[0], a[1] - b[1]);

function nextCurve(segment: PathSegment<number>, anchor: Flat, previous: PathCurve | undefined): PathCurve | undefined {
  if (segment.kind === "line") {
    const from = previous?.to ?? anchor;
    const to = lineEnd(from, segment.length, segment.angle);
    return to && { kind: "line", item: segment.id, from, to };
  }

  const { id, radius, start, sweep } = segment;
  const [dx, dy] = radialPoint([0, 0], radius, start);
  const centre: Flat = previous ? [previous.to[0] - dx, previous.to[1] - dy] : anchor;
  const arc = arcCurve(id, centre, radius, start, sweep);
  if (!arc || !previous) return arc;
  // Keep a shared vertex despite rounding when converting back from centre and radius.
  return gap(previous.to, arc.from) < SAME ? { ...arc, from: previous.to } : undefined;
}

export function pathShape({ shape, plane, x, y, segments, close, rounds }: PathAt<number>): PathShape | undefined {
  if (segments.length > MAX_PATH_SEGMENTS || !Number.isFinite(x) || !Number.isFinite(y)) return undefined;
  const curves = pathCurves(segments, [x, y]);
  if (!curves || (close !== undefined && !finishLoop(curves, close))) return undefined;
  const open = close === undefined;
  const rounded = roundedCurves(curves, open, rounds);
  return rounded && { shape, plane, x, y, curves: rounded, ...(open && { open }) };
}

function pathCurves(segments: readonly PathSegment<number>[], anchor: Flat) {
  const curves: PathCurve[] = [];
  let previous: PathCurve | undefined;
  for (const segment of segments) {
    const curve = nextCurve(segment, anchor, previous);
    if (!curve) return undefined;
    curves.push(curve);
    previous = curve;
  }
  return curves;
}

function finishLoop(curves: PathCurve[], item: string) {
  const first = curves[0];
  const last = curves.at(-1);
  if (!first || !last) return false;
  const { to: from } = last;
  const { from: to } = first;
  if (gap(from, to) < SAME) return true;
  if (!usableLine(from, to)) return false;
  curves.push({ kind: "line", item, from, to });
  return true;
}

function readSegment(segment: PathSegment<string>, values: Values): PathSegment<number> | undefined {
  if (segment.kind === "line") {
    const length = evaluate(segment.length, "length", values);
    const angle = evaluate(segment.angle, "angle", values);
    return length.ok && angle.ok ? { ...segment, length: length.value, angle: angle.value } : undefined;
  }
  const radius = evaluate(segment.radius, "length", values);
  const start = evaluate(segment.start, "angle", values);
  const sweep = evaluate(segment.sweep, "angle", values);
  return radius.ok && start.ok && sweep.ok
    ? { ...segment, radius: radius.value, start: start.value, sweep: sweep.value }
    : undefined;
}

export function readPath(input: PathAt<string>, design: Design): PathShape | undefined {
  if (input.segments.length > MAX_PATH_SEGMENTS) return undefined;
  const parameters = parameterValues(design.parameters);
  if (!parameters.ok) return undefined;
  const x = evaluate(input.x, "length", parameters.values);
  const y = evaluate(input.y, "length", parameters.values);
  if (!x.ok || !y.ok) return undefined;
  const segments: PathSegment<number>[] = [];
  for (const segment of input.segments) {
    const resolved = readSegment(segment, parameters.values);
    if (!resolved) return undefined;
    segments.push(resolved);
  }
  const rounds = readRounds(input.rounds, parameters.values);
  return rounds && pathShape({ ...input, x: x.value, y: y.value, segments, rounds });
}
