import { isItemName } from "../design/names";
import { SAME } from "../engine/outline";
import { Directions } from "./directions";
import { type Distance, solveDistances } from "./distances";
import type { LineRelation } from "./relations";

/** Both tagged path lines and untagged line chains, after field evaluation. */
interface Segment {
  readonly id: string;
  readonly kind?: string | undefined;
  readonly length?: number | undefined;
  readonly angle?: number | undefined;
  readonly driving?: string | undefined;
  readonly axis?: string | undefined;
}

interface Relation {
  readonly first: string;
  readonly second: string;
  readonly kind: LineRelation<number>["kind"];
  readonly angle?: number | undefined;
  readonly distance?: number | undefined;
}

export interface Size {
  readonly at: number;
  readonly fixed: boolean;
  value: number;
}

/** Only these working copies change. Each equal group shares a single size. */
export interface Line {
  readonly at: number;
  readonly fixedAngle: boolean;
  size: Size;
  angle: number;
}

function validLength(value: number | undefined): value is number {
  return value !== undefined && Number.isFinite(value) && value > SAME;
}

function lineOf({ length, angle, axis, driving }: Segment, at: number): Line | undefined {
  if (!validLength(length)) return undefined;
  if (angle === undefined || !Number.isFinite(angle)) return undefined;
  const fixed = driving === "length" || driving === "both";
  const fixedAngle = axis !== undefined || driving === "angle" || driving === "both";
  return { at, angle: angle % 360, fixedAngle, size: { at, fixed, value: length } };
}

function linesOf(segments: readonly Segment[]) {
  const lines = new Map<string, Line>();
  const ids = segments.map(({ id }) => id);
  if (!ids.every(isItemName) || new Set(ids).size !== ids.length) return undefined;
  for (const [at, segment] of segments.entries()) {
    if (segment.kind !== undefined && segment.kind !== "line") continue;
    const line = lineOf(segment, at);
    if (!line) return undefined;
    lines.set(segment.id, line);
  }
  return lines;
}

function masterSize(a: Size, b: Size) {
  if (a.fixed !== b.fixed) return a.fixed ? a : b;
  return a.at < b.at ? a : b;
}

function joinLengths(lines: Iterable<Line>, a: Size, b: Size) {
  if (a.fixed && b.fixed && Math.abs(a.value - b.value) > SAME) return false;
  const master = masterSize(a, b);
  for (const line of lines) {
    if (line.size === a || line.size === b) line.size = master;
  }
  return true;
}

function orderedPair(lines: ReadonlyMap<string, Line>, relation: Relation): [Line, Line] | undefined {
  const a = lines.get(relation.first);
  const b = lines.get(relation.second);
  if (!a || !b || a === b) return undefined;
  return a.at < b.at ? [a, b] : [b, a];
}

function linkAngle(first: Line, second: Line, angle: number | undefined, directions: Directions) {
  if (angle === undefined || !(angle > 0 && angle < 180)) return false;
  // At a shared vertex the incoming ray points back along the first line.
  directions.link(first, second, second.at === first.at + 1 ? 180 - angle : angle);
  return true;
}

function constrain(
  lines: ReadonlyMap<string, Line>,
  relation: Relation,
  directions: Directions,
  distances: Distance[],
) {
  const pair = orderedPair(lines, relation);
  if (!pair) return false;
  const [first, second] = pair;
  const { kind, angle, distance } = relation;
  switch (kind) {
    case "equal":
      return joinLengths(lines.values(), first.size, second.size);
    case "distance":
      if (!validLength(distance)) return false;
      distances.push({ first, second, distance });
      break;
    case "angle":
      return linkAngle(first, second, angle, directions);
    case "parallel":
    case "perpendicular":
      directions.link(first, second, kind === "parallel" ? "parallel" : 90);
      break;
    default:
      return kind satisfies never;
  }
  return true;
}

function solved<T extends Segment>(segment: T, line: Line | undefined) {
  if (!line) return segment;
  const fixed = segment.driving === "length" || segment.driving === "both";
  return {
    ...segment,
    length: fixed ? segment.length : line.size.value,
    angle: line.fixedAngle ? segment.angle : line.angle,
  };
}

function resolve(segments: readonly Segment[], relations: readonly Relation[]) {
  const lines = linesOf(segments);
  if (!lines) return undefined;
  const directions = new Directions();
  const distances: Distance[] = [];
  for (const relation of relations) {
    if (!constrain(lines, relation, directions, distances)) return undefined;
  }
  if (!directions.solve()) return undefined;
  const gaps = solveDistances(distances, lines.values());
  return gaps === undefined ? undefined : { lines, directions, gaps };
}

/** Each equal-length group shares one size. Redundant distances do not remove another freedom. */
export function lineDimensionsFixed(segments: readonly Segment[], relations: readonly Relation[]) {
  const result = resolve(segments, relations);
  if (!result?.directions.allFixed(result.lines.values())) return false;
  const sizes = new Set<Size>();
  for (const { size } of result.lines.values()) if (!size.fixed) sizes.add(size);
  return sizes.size === result.gaps;
}

/** Solve the untrimmed author segments, before constructing any derived or rounded edges. */
export function solveLines<T extends Segment>(segments: readonly T[], relations: readonly Relation[] = []) {
  if (!relations.length) return segments;
  const result = resolve(segments, relations);
  return result && segments.map((segment) => solved(segment, result.lines.get(segment.id)));
}
