import { evaluate, type Values } from "../../design/formula/evaluate";
import { parameterValues } from "../../design/formula/parameters";
import { difference, length } from "../../engine/flat";
import { SAME } from "../../engine/outline";
import type { LineCurve } from "../../engine/profile";
import type { LineSegment } from "../../sketch/line";
import { readSketch } from "../../sketch/sketch";
import { finished } from "./offset-draft";
import { angleText, lengthText } from "./path-draft";
import type { Relation } from "./relation-draft";
import type { Drawing } from "./sketch-mode";

function preserve(source: string, kind: "length" | "angle", value: number, values: Values) {
  const earlier = evaluate(source, kind, values);
  if (earlier.ok) {
    const delta = Math.abs(earlier.value - value);
    const gap = kind === "angle" ? Math.min(delta % 360, 360 - (delta % 360)) : delta;
    if (gap < SAME) return source;
  }
  return kind === "length" ? lengthText(value) : angleText(value);
}

/** When a relation goes away, the newly free values start where the solver left them. */
function keepGeometry<S extends LineSegment<string>>(segment: S, curve: LineCurve | undefined, values: Values) {
  if (!curve) return segment;
  const { driving, axis } = segment;
  const fixedLength = driving === "length" || driving === "both";
  const fixedAngle = axis || driving === "angle" || driving === "both";
  const delta = difference(curve.to, curve.from);
  return {
    ...segment,
    length: fixedLength ? segment.length : preserve(segment.length, "length", length(delta), values),
    angle: fixedAngle
      ? segment.angle
      : preserve(segment.angle, "angle", (Math.atan2(delta[1], delta[0]) * 180) / Math.PI, values),
  };
}

function releaseSides(draft: Extract<Drawing, { phase: "draw" }>): Drawing {
  if (draft.input.shape !== "rectangle" || !draft.input.equalSides) return draft;
  const { equalSides, ...input } = draft.input;
  const other = equalSides === "width" ? "height" : "width";
  const shape = readSketch(finished(draft), draft.base.design);
  if (shape?.shape !== "rectangle") return draft;
  return { ...draft, input: { ...input, [other]: lengthText(shape[other]) } };
}

function currentLines(draft: Exclude<Drawing, { phase: "draw" }>) {
  const { rounds: _, ...sharp } = draft.input;
  const shape = readSketch(sharp, draft.base.design);
  const lines = new Map<string, LineCurve>();
  if (!shape || !("curves" in shape)) return lines;
  for (const curve of shape.curves) if (curve.kind === "line") lines.set(curve.item, curve);
  return lines;
}

export function withoutRelation<D extends Exclude<Drawing, { phase: "draw" }>>(draft: D, relation: Relation): D {
  const { relations = [], ...input } = draft.input;
  const kept = relations.filter((item) => item !== relation);
  return { ...draft, input: kept.length ? { ...input, relations: kept } : input };
}

export function releaseRelation(draft: Drawing, relation?: Relation): Drawing {
  if (draft.phase === "draw") return releaseSides(draft);
  if (!relation) return draft;
  const parameters = parameterValues(draft.base.design.parameters);
  if (!parameters.ok) return draft;
  const lines = currentLines(draft);
  const keep = <S extends LineSegment<string>>(segment: S) =>
    keepGeometry(segment, lines.get(segment.id), parameters.values);
  const next = withoutRelation(draft, relation);
  if (next.phase === "line") {
    const segments = next.input.segments.map(keep);
    return { ...next, input: { ...next.input, segments } };
  }
  const segments = next.input.segments.map((segment) => (segment.kind === "line" ? keep(segment) : segment));
  return { ...next, input: { ...next.input, segments } };
}
