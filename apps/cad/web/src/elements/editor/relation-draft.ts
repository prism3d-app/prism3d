import { cross, difference, dot, length } from "../../engine/flat";
import { SAME } from "../../engine/outline";
import type { LineCurve } from "../../engine/profile";
import type { RectangleInput } from "../../sketch/rectangle";
import type { LineRelation } from "../../sketch/relations";
import { type DimensionTarget, dimensionGeometry } from "./dimension-draft";
import { angleText, lengthText } from "./path-draft";
import { editedSize } from "./rectangle-draft";
import { withUnit } from "./sketch-input";
import type { Drawing } from "./sketch-mode";

export type Relation = LineRelation<string>;
export type Measure = "angle" | "distance";
export type Edge = DimensionTarget & { readonly curve: LineCurve };
export type Pair = {
  readonly draft: Drawing;
  readonly edges: readonly Edge[];
  readonly first: Edge;
  readonly second: Edge;
};

export const names = {
  equal: "Equal length",
  parallel: "Parallel",
  perpendicular: "Perpendicular",
  angle: "Angle",
  distance: "Distance",
} as const;

export const relationsOf = ({ input }: Drawing) => ("relations" in input ? (input.relations ?? []) : []);
const samePair = ({ first, second }: Pair, relation: Relation) =>
  (first.curve.item === relation.first && second.curve.item === relation.second) ||
  (first.curve.item === relation.second && second.curve.item === relation.first);

export function existing(pair: Pair, kind: Relation["kind"]) {
  return relationsOf(pair.draft).find((relation) => relation.kind === kind && samePair(pair, relation));
}

/** Show the connected constraints, not unrelated pairs elsewhere in the sketch. */
export function connected(pair: Pair) {
  const ids = new Set([pair.first.curve.item, pair.second.curve.item]);
  const relations = relationsOf(pair.draft);
  for (const id of ids) {
    for (const relation of relations) {
      if (relation.first === id) ids.add(relation.second);
      if (relation.second === id) ids.add(relation.first);
    }
  }
  return relations.filter(({ first }) => ids.has(first));
}

const along = (edge: Edge) => difference(edge.curve.to, edge.curve.from);

function straightBetween({ draft, first, second }: Pair) {
  if (draft.input.shape !== "path") return true;
  const { segments } = draft.input;
  const at = (edge: Edge) => segments.findIndex(({ id }) => id === edge.curve.item);
  const a = at(first);
  const b = at(second);
  return segments.slice(Math.min(a, b) + 1, Math.max(a, b)).every((segment) => segment.kind === "line");
}

export function separation(pair: Pair) {
  if (!straightBetween(pair)) return undefined;
  const { first, second } = pair;
  const a = along(first);
  const b = along(second);
  if (Math.abs(cross(a, b)) > SAME * length(a) * length(b)) return undefined;
  const gap = Math.abs(cross(a, difference(second.curve.from, first.curve.from))) / length(a);
  return gap > SAME ? gap : undefined;
}

function includedAngle({ draft, first, second }: Pair) {
  const a = along(first);
  const b = along(second);
  const segments = "segments" in draft.input ? draft.input.segments : [];
  const at = (edge: Edge) => segments.findIndex(({ id }) => id === edge.curve.item);
  const adjacent = Math.abs(at(first) - at(second)) === 1;
  return (Math.atan2(Math.abs(cross(a, b)), dot(a, b) * (adjacent ? -1 : 1)) * 180) / Math.PI;
}

export function initialMeasure(pair: Pair, kind: Measure) {
  const saved = existing(pair, kind);
  if (saved?.kind === "distance") return saved.distance;
  if (saved?.kind === "angle") return saved.angle;
  if (kind === "angle") return angleText(includedAngle(pair));
  if (pair.draft.input.shape === "rectangle") {
    const input = pair.draft.input;
    return input[input.equalSides ?? (pair.first.field === "width" ? "height" : "width")];
  }
  return lengthText(separation(pair) ?? 0);
}

function master(input: RectangleInput, first: Edge) {
  if (input.driving === "both") return input.width === input.height ? "width" : undefined;
  return input.driving ?? (first.field === "width" ? "width" : "height");
}

function rectangleChange({ draft, first }: Pair, kind: Relation["kind"], value: string) {
  if (draft.phase !== "draw" || draft.input.shape !== "rectangle") return undefined;
  const { input } = draft;
  if (kind === "distance") {
    const field = first.field === "width" ? "height" : "width";
    return { ...draft, input: editedSize(input, field, value) };
  }
  const equalSides = master(input, first);
  if (!equalSides) return undefined;
  const size = input[equalSides];
  return {
    ...draft,
    input: { ...input, equalSides, width: size, height: size, ...(input.driving && { driving: equalSides }) },
  };
}

function updatedRelations(pair: Pair, kind: Relation["kind"], value: string) {
  const current = existing(pair, kind);
  const ids = { first: current?.first ?? pair.first.curve.item, second: current?.second ?? pair.second.curve.item };
  const relation: Relation =
    kind === "angle"
      ? { ...ids, kind, angle: value }
      : kind === "distance"
        ? { ...ids, kind, distance: value }
        : { ...ids, kind };
  const before = relationsOf(pair.draft);
  return current ? before.map((item) => (item === current ? relation : item)) : [...before, relation];
}

function chainChange<D extends Exclude<Drawing, { phase: "draw" }>>(draft: D, relations: readonly Relation[]): D {
  return { ...draft, input: { ...draft.input, relations }, hover: undefined };
}

/** Refuse the whole edit before it can displace an endpoint or invalidate a closed outline. */
export function relationChange(pair: Pair, kind: Relation["kind"], source = ""): Drawing | undefined {
  const { design } = pair.draft.base;
  const value = withUnit(source, kind === "angle" ? "deg" : design.units);
  const next =
    pair.draft.phase === "draw"
      ? rectangleChange(pair, kind, value)
      : chainChange(pair.draft, updatedRelations(pair, kind, value));
  return next && dimensionGeometry(next) && next;
}
