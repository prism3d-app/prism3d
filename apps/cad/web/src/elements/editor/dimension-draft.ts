import type { Design } from "../../design/design";
import type { Curve, Flat } from "../../engine/engine";
import { difference, length } from "../../engine/flat";
import { profileIssue } from "../../engine/profile";
import type { LineSegment } from "../../sketch/line";
import { RECTANGLE_SIDES } from "../../sketch/rectangle";
import { readSketch } from "../../sketch/sketch";
import { linkedRadius } from "./link-fields";
import { finished, outlineOf } from "./offset-draft";
import { lengthText, type PathInput } from "./path-draft";
import { distanceTo } from "./projection-pick";
import { editedSize } from "./rectangle-draft";
import { type LineInput, withUnit } from "./sketch-input";
import type { Drawing } from "./sketch-mode";

export interface DimensionTarget {
  readonly curve: Curve;
  readonly label: string;
  readonly field: "width" | "height" | "diameter" | "radius" | "length";
  readonly source: string;
  readonly mm: number;
}

const EDGES = {
  front: { label: "Bottom edge", field: "width" },
  right: { label: "Right edge", field: "height" },
  back: { label: "Top edge", field: "width" },
  left: { label: "Left edge", field: "height" },
} as const;

function ready(draft: Drawing) {
  if (draft.pending) return false;
  if (draft.phase === "draw") {
    if (draft.first || draft.moving) return false;
    return draft.input.shape === "rectangle" || (draft.input.shape === "circle" && draft.placed);
  }
  return !placingSegment(draft);
}

function placingSegment(draft: Exclude<Drawing, { phase: "draw" }>) {
  // An axis suggestion can keep a hover alive even after the pointer leaves the sheet.
  if (draft.phase === "path" && (draft.edit || draft.radial)) return true;
  return draft.issue || draft.conflict || Object.values(draft.fields).some((value) => value.trim());
}

export function dimensionGeometry(draft: Drawing) {
  if (!ready(draft)) return undefined;
  const input = finished(draft);
  const shape = readSketch(input, draft.base.design);
  if (!shape) return undefined;
  const curves = outlineOf(shape);
  if (!curves) return undefined;
  if (!("open" in shape && shape.open) && profileIssue({ curves })) return undefined;
  return { input, shape, curves };
}

function untrimmed({ rounds, ...input }: LineInput | PathInput, curves: readonly Curve[], design: Design) {
  if (!rounds?.length) return curves;
  const shape = readSketch(input, design);
  return shape && outlineOf(shape);
}

/** Measure before rounding, but pick the visible curves by ID. Generated rounds and closing edges have no source. */
function segmentTargets(input: LineInput | PathInput, curves: readonly Curve[], design: Design) {
  const original = untrimmed(input, curves, design);
  if (!original) return [];
  const byId = new Map(curves.map((curve) => [curve.item, curve]));
  const targets: DimensionTarget[] = [];
  let arcs = 0;
  for (const [index, segment] of input.segments.entries()) {
    const curve = byId.get(segment.id);
    if (!curve) continue;
    const full = original[index];
    if ("length" in segment && full?.kind === "line") {
      const mm = length(difference(full.to, full.from));
      const source = lineSource(segment, mm, input);
      targets.push({ curve, label: `Line ${index + 1}`, field: "length", source, mm });
    } else if ("radius" in segment && curve.kind === "arc") {
      targets.push({ curve, label: `Arc ${++arcs}`, field: "radius", source: segment.radius, mm: curve.radius });
    }
  }
  return targets;
}

function lineSource(segment: LineSegment<string>, mm: number, input: LineInput | PathInput) {
  // A free length may be solved from a relation. Never offer its old seed as the current dimension.
  const fixed = segment.driving === "length" || segment.driving === "both";
  return !fixed && input.relations?.length ? lengthText(mm) : segment.length;
}

export function dimensionTargets(draft: Drawing): readonly DimensionTarget[] {
  return allDimensions(draft).filter(({ curve }) => !linkedRadius(draft.input, curve.item));
}

function allDimensions(draft: Drawing): readonly DimensionTarget[] {
  const resolved = dimensionGeometry(draft);
  if (!resolved) return [];
  const { input, shape, curves } = resolved;
  if ("segments" in input) return segmentTargets(input, curves, draft.base.design);
  const [rim] = curves;
  if (input.shape === "circle" && rim?.kind === "circle") {
    return [{ curve: rim, label: "Circle", field: "diameter", source: input.diameter, mm: rim.radius * 2 }];
  }
  if (input.shape !== "rectangle" || shape.shape !== "rectangle") return [];
  // Pick the trimmed line but drive the original extent, not the length left between rounds.
  return RECTANGLE_SIDES.flatMap((item) => {
    const curve = curves.find((edge) => edge.item === item);
    const { field, label } = EDGES[item];
    return curve ? [{ curve, label, field, source: input[input.equalSides ?? field], mm: shape[field] }] : [];
  });
}

// Match the sketch's corner and trim picks at any zoom.
const REACH_PX = 10;

export function nearestDimension(
  targets: readonly DimensionTarget[],
  point: Flat,
  pixelsPerMm: number,
): DimensionTarget | undefined {
  if (!(pixelsPerMm > 0)) return undefined;
  let nearest: DimensionTarget | undefined;
  let best = REACH_PX / pixelsPerMm;
  for (const target of targets) {
    const gap = distanceTo(target.curve, point);
    if (gap < best) {
      nearest = target;
      best = gap;
    }
  }
  return nearest;
}

function editedLength<S extends LineSegment<string>>(segment: S, source: string) {
  const angle = segment.driving === "angle" || segment.driving === "both";
  return { ...segment, length: source, driving: angle ? "both" : "length" } as const;
}

function editedDraft(draft: Drawing, { curve, field }: DimensionTarget, source: string): Drawing | undefined {
  if (draft.phase === "draw") {
    if (field === "length") return undefined;
    return { ...draft, input: editedSize(draft.input, field, source) };
  }
  if (draft.phase === "line") {
    const segments = draft.input.segments.map((line) => (line.id === curve.item ? editedLength(line, source) : line));
    return { ...draft, hover: undefined, input: { ...draft.input, segments } };
  }
  const segments = draft.input.segments.map((segment) => {
    if (segment.id !== curve.item) return segment;
    if (segment.kind === "line") return editedLength(segment, source);
    return { ...segment, radius: source };
  });
  return { ...draft, hover: undefined, input: { ...draft.input, segments } };
}

export function resizeDimension(draft: Drawing, target: DimensionTarget, value: string): Drawing | undefined {
  const { curve, field } = target;
  const matches = dimensionTargets(draft).some((item) => item.field === field && item.curve.item === curve.item);
  if (!matches) return undefined;
  const changed = editedDraft(draft, target, withUnit(value, draft.base.design.units));
  return changed && dimensionGeometry(changed) && changed;
}
