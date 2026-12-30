import type { Curve, Flat } from "../../engine/engine";
import { cross, difference, length } from "../../engine/flat";
import { SAME } from "../../engine/outline";
import { RECTANGLE_SIDES } from "../../sketch/rectangle";
import type { SketchInput } from "../../sketch/sketch";
import { distanceTo } from "./projection-pick";

export type LinkKind = "tangent" | "concentric" | "touching" | "midpoint" | "symmetric" | "equalRadius";
type PointName = "start" | "end" | "center";

export interface LinkPick {
  readonly curve: Curve;
  readonly label: string;
  readonly point?: PointName;
  readonly step?: string;
}

/** Match Dimension: lines use segment positions and arcs have their own numbering. */
function segmentNames(input: Extract<SketchInput, { shape: "line" | "path" }>) {
  const names = new Map<string, string>();
  let arcs = 0;
  for (const [index, segment] of input.segments.entries()) {
    if ("length" in segment) names.set(segment.id, `Line ${index + 1}`);
    if ("radius" in segment) names.set(segment.id, `Arc ${++arcs}`);
  }
  return names;
}

function authoredNames(input: SketchInput, fixed: boolean): ReadonlyMap<string, string> {
  if (input.shape === "circle") return new Map([["rim", "Circle"]]);
  if (input.shape === "rectangle" && fixed) return new Map(RECTANGLE_SIDES.map((id, i) => [id, `Line ${i + 1}`]));
  if (!("segments" in input)) return new Map();
  if (!fixed && input.shape === "path" && input.segments.some(({ kind }) => kind === "bezier")) return new Map();
  return segmentNames(input);
}

function excludedEnds(input: SketchInput, curves: readonly Curve[]) {
  const closed = input.shape === "rectangle" || ("close" in input && input.close !== undefined);
  const rounds = "rounds" in input ? input.rounds : undefined;
  const ends = new Set(rounds?.map(({ after }) => after));
  const last = curves.at(-1);
  // At a closed seam keep the first start. A closing line or round is already excluded by ID.
  if (closed && last && curves[0]?.kind !== "bezier") ends.add(last.item);
  return { ends, firstStart: rounds?.some(({ id }) => id === last?.item) };
}

/** The incoming segment owns each shared vertex, unless it cannot be selected. */
function pointNames(curve: Curve, previous: Curve | undefined, excluded: ReturnType<typeof excludedEnds>): PointName[] {
  if (curve.kind === "circle") return ["center"];
  const points: PointName[] = [];
  const start = previous ? previous.kind === "bezier" : !excluded.firstStart;
  if (start) points.push("start");
  if (!excluded.ends.has(curve.item)) points.push("end");
  if (curve.kind === "arc") points.push("center");
  return points;
}

export function linkPicks(
  input: SketchInput,
  curves: readonly Curve[],
  step?: { readonly id: string; readonly name: string },
): readonly LinkPick[] {
  const names = authoredNames(input, !!step);
  const excluded = excludedEnds(input, curves);
  const picks: LinkPick[] = [];
  for (const [index, curve] of curves.entries()) {
    const name = names.get(curve.item);
    if (!name) continue;
    const pick = step ? { curve, label: `${step.name} · ${name}`, step: step.id } : { curve, label: name };
    picks.push(pick);
    for (const point of pointNames(curve, curves[index - 1], excluded)) {
      picks.push({ ...pick, point, label: `${pick.label} ${point}` });
    }
  }
  return picks;
}

export function pickPosition({ curve, point }: LinkPick): Flat | undefined {
  if (point === "center" && "centre" in curve) return curve.centre;
  if (point === "start" && "from" in curve) return curve.from;
  if (point === "end" && "to" in curve) return curve.to;
  return undefined;
}

type Role = "point" | "line" | "round";

function role(pick: LinkPick): Role | undefined {
  if (pick.curve.kind === "bezier") return undefined;
  if (pick.point) return pickPosition(pick) && "point";
  return pick.curve.kind === "line" ? "line" : "round";
}

function tangentPair(first: Role | undefined, second: Role | undefined) {
  if (first === "round") return second === "line" || second === "round";
  return first === "line" && second === "round";
}

export function compatible(kind: LinkKind, moving: LinkPick, fixed: LinkPick): boolean {
  const first = role(moving);
  const second = role(fixed);
  switch (kind) {
    case "touching":
    case "symmetric":
      return first === "point" && second === "point";
    case "midpoint":
      return first === "point" && second === "line";
    case "tangent":
      return tangentPair(first, second);
    case "concentric":
    case "equalRadius":
      return first === "round" && second === "round";
    default:
      return kind satisfies never;
  }
}

export function tangentSide(moving: LinkPick, fixed: LinkPick): "left" | "right" | undefined {
  if (moving.point || fixed.point) return undefined;
  const [line, round] = moving.curve.kind === "line" ? [moving.curve, fixed.curve] : [fixed.curve, moving.curve];
  if (line.kind !== "line" || !("centre" in round)) return undefined;
  const along = difference(line.to, line.from);
  const side = cross(along, difference(round.centre, line.from));
  if (Math.abs(side) <= SAME * length(along)) return undefined;
  return side > 0 ? "left" : "right";
}

// Match Dimension's screen reach at any zoom.
const REACH_PX = 10;

function gapTo(pick: LinkPick, point: Flat) {
  if (!pick.point) return distanceTo(pick.curve, point);
  const position = pickPosition(pick);
  return position ? length(difference(point, position)) : Infinity;
}

export function pickLink(
  picks: readonly LinkPick[],
  point: Flat,
  pixelsPerMm: number,
): LinkPick | "ambiguous" | undefined {
  if (!(pixelsPerMm > 0)) return undefined;
  let nearest: LinkPick | undefined;
  const reach = REACH_PX / pixelsPerMm;
  let best = Infinity;
  let second = Infinity;
  for (const pick of picks) {
    const gap = gapTo(pick, point);
    if (!(gap < reach)) continue;
    if (gap < best) {
      second = best;
      best = gap;
      nearest = pick;
    } else {
      second = Math.min(second, gap);
    }
  }
  // A click can be rounded to a CSS pixel. Don't use a subpixel advantage to break a tie.
  return (second - best) * pixelsPerMm < 1 ? "ambiguous" : nearest;
}
