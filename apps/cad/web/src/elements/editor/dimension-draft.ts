import type { Curve, Flat } from "../../engine/engine";
import { profileIssue } from "../../engine/profile";
import { RECTANGLE_SIDES } from "../../sketch/rectangle";
import { readSketch } from "../../sketch/sketch";
import { finished, outlineOf } from "./offset-draft";
import type { PathDraft, PathInput } from "./path-draft";
import { distanceTo } from "./projection-pick";
import { editedSize } from "./rectangle-draft";
import { withUnit } from "./sketch-input";
import type { Drawing } from "./sketch-mode";

export interface DimensionTarget {
  readonly curve: Curve;
  readonly label: string;
  readonly field: "width" | "height" | "diameter" | "radius";
  readonly source: string;
  readonly mm: number;
}

const EDGES = {
  front: { label: "Bottom edge", field: "width" },
  right: { label: "Right edge", field: "height" },
  back: { label: "Top edge", field: "width" },
  left: { label: "Left edge", field: "height" },
} as const;

function pendingSegment({ edit, radial, hover, fields, issue }: PathDraft) {
  return edit || radial || hover || issue || Object.keys(fields).length;
}

function ready(draft: Drawing) {
  if (draft.pending || draft.phase === "line") return false;
  if (draft.phase === "path") return !pendingSegment(draft);
  if (draft.first || draft.moving) return false;
  return draft.input.shape === "rectangle" || (draft.input.shape === "circle" && draft.placed);
}

function geometry(draft: Drawing) {
  if (!ready(draft)) return undefined;
  const input = finished(draft);
  const shape = readSketch(input, draft.base.design);
  if (!shape) return undefined;
  const curves = outlineOf(shape);
  if (!curves) return undefined;
  if (!("open" in shape && shape.open) && profileIssue({ curves })) return undefined;
  return { input, shape, curves };
}

/** Rounds add arcs to the outline, but only a center arc has a segment radius to edit. */
function arcTargets(input: PathInput, curves: readonly Curve[]) {
  const byId = new Map(curves.map((curve) => [curve.item, curve]));
  const targets: DimensionTarget[] = [];
  for (const segment of input.segments) {
    if (segment.kind !== "arc") continue;
    const curve = byId.get(segment.id);
    if (curve?.kind !== "arc") continue;
    const label = `Arc ${targets.length + 1}`;
    targets.push({ curve, label, field: "radius", source: segment.radius, mm: curve.radius });
  }
  return targets;
}

export function dimensionTargets(draft: Drawing): readonly DimensionTarget[] {
  const resolved = geometry(draft);
  if (!resolved) return [];
  const { input, shape, curves } = resolved;
  if (input.shape === "path") return arcTargets(input, curves);
  const [rim] = curves;
  if (input.shape === "circle" && rim?.kind === "circle") {
    return [{ curve: rim, label: "Circle", field: "diameter", source: input.diameter, mm: rim.radius * 2 }];
  }
  if (input.shape !== "rectangle" || shape.shape !== "rectangle") return [];
  // Pick the trimmed line but drive the original extent, not the length left between rounds.
  return RECTANGLE_SIDES.flatMap((item) => {
    const curve = curves.find((edge) => edge.item === item);
    const { field, label } = EDGES[item];
    return curve ? [{ curve, label, field, source: input[field], mm: shape[field] }] : [];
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

function editedRadius(input: PathInput, item: string, radius: string): PathInput {
  const segments = input.segments.map((segment) =>
    segment.kind === "arc" && segment.id === item ? { ...segment, radius } : segment,
  );
  return { ...input, segments };
}

export function resizeDimension(draft: Drawing, target: DimensionTarget, value: string): Drawing | undefined {
  const { curve, field } = target;
  const matches = dimensionTargets(draft).some((item) => item.field === field && item.curve.item === curve.item);
  if (!matches || draft.phase === "line") return undefined;
  const source = withUnit(value, draft.base.design.units);
  const changed =
    draft.phase === "draw"
      ? { ...draft, input: editedSize(draft.input, field, source) }
      : { ...draft, input: editedRadius(draft.input, curve.item, source) };
  return geometry(changed) && changed;
}
