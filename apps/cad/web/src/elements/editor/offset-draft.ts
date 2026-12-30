import { evaluate } from "../../design/formula/evaluate";
import { parameterValues } from "../../design/formula/parameters";
import type { Curve, Flat } from "../../engine/engine";
import { SAME } from "../../engine/outline";
import { insideIsLeft, type OffsetIssue, offsetChain } from "../../sketch/offset";
import { rectangleProfile } from "../../sketch/rectangle";
import { readSketch, type SketchInput, type SketchShape, sketchInputOf } from "../../sketch/sketch";
import { chainInput, circleInput, shapeAfter } from "./offset-input";
import { distanceTo } from "./projection-pick";
import { sizeIn, unitInput, withUnit } from "./sketch-input";
import type { Drawing } from "./sketch-mode";

export type Side = "outside" | "inside" | "left" | "right";
export type Result = "new" | "replace";

/** The open sketch's outline being drawn again at a distance, before anything is changed. */
export interface OffsetDraft {
  readonly phase: "offset";
  readonly draft: Drawing;
  /** The sketch as Finish sketch would save it. */
  readonly source: SketchInput;
  /** Its outline as it is drawn, rounded corners included. */
  readonly curves: readonly Curve[];
  readonly closed: boolean;
  readonly distance: string;
  readonly side: Side;
  readonly result: Result;
  readonly pending?: boolean | undefined;
  readonly issue?: string | undefined;
}

export const offsetStart = "#cad-offset-distance";
export const offsetTool = ".cad-sketch-offset";

function outlineOf(shape: SketchShape): readonly Curve[] | undefined {
  if ("curves" in shape) return shape.curves;
  if (shape.shape === "rectangle") return rectangleProfile(shape)?.curves;
  return [{ kind: "circle", item: "rim", centre: [shape.x, shape.y], radius: shape.diameter / 2 }];
}

const finished = ({ phase, input, base }: Drawing): SketchInput =>
  phase === "draw" ? unitInput(input, base.design.units) : input;

/** Any sketch with a usable outline can be offset. */
export function startOffset(draft: Drawing): OffsetDraft | undefined {
  if (draft.pending) return undefined;
  const source = finished(draft);
  const shape = readSketch(source, draft.base.design);
  const curves = shape && outlineOf(shape);
  if (!shape || !curves?.length) return undefined;
  const closed = !("open" in shape && shape.open);
  return {
    phase: "offset",
    draft,
    source,
    curves,
    closed,
    distance: "",
    side: closed ? "outside" : "left",
    result: "new",
  };
}

export const canOffset = (draft: Drawing) => !!startOffset(draft);

/** The two sides this outline has: in and out of a closed one, left and right of the way an open one is drawn. */
export const sidesOf = ({ closed }: Pick<OffsetDraft, "closed">): readonly Side[] =>
  closed ? ["outside", "inside"] : ["left", "right"];

/** A saved sketch keeps its kind, so its outline can only be replaced by one of the same kind. */
export const canReplace = ({ draft, source, curves }: OffsetDraft) =>
  !draft.step || shapeAfter(source, curves) === source.shape;

/** The distance in millimetres, or nothing unless it is a length above zero. */
function distanceOf({ distance, draft }: OffsetDraft) {
  const { design } = draft.base;
  const parameters = parameterValues(design.parameters);
  if (!parameters.ok) return undefined;
  const read = evaluate(withUnit(distance, design.units), "length", parameters.values);
  return read.ok && read.value > 0 ? read.value : undefined;
}

/** The distance to the left of the way the outline is drawn. */
function leftward({ side, curves }: OffsetDraft, distance: number) {
  if (side === "left" || side === "right") return side === "left" ? distance : -distance;
  return (side === "inside") === insideIsLeft(curves) ? distance : -distance;
}

export type Reason = "blank" | "distance" | "unusable" | OffsetIssue;
export type Outcome =
  | { readonly ok: true; readonly input: SketchInput; readonly curves: readonly Curve[] }
  | { readonly ok: false; readonly reason: Reason };
const refused = (reason: Reason): Outcome => ({ ok: false, reason });

function movedInput(mode: OffsetDraft, distance: number): SketchInput | OffsetIssue {
  const { source, curves, closed, side, result } = mode;
  const guides = result === "replace";
  const [rim] = curves;
  if (source.shape === "circle" && rim?.kind === "circle") {
    const radius = rim.radius + (side === "outside" ? distance : -distance);
    return radius > SAME ? circleInput(source, radius, guides) : "collapse";
  }
  const moved = offsetChain(curves, !closed, leftward(mode, distance));
  return moved.ok ? chainInput(source, moved.curves, closed, guides) : moved.issue;
}

/** The outline at the distance and side that are entered, as the sketch it would be saved as, or why there is none. */
export function offsetOf(mode: OffsetDraft): Outcome {
  if (!mode.distance.trim()) return refused("blank");
  const distance = distanceOf(mode);
  if (distance === undefined) return refused("distance");
  const input = movedInput(mode, distance);
  if (typeof input === "string") return refused(input);
  // The preview is read back from the sketch, so it shows exactly what would be built.
  const shape = readSketch(input, mode.draft.base.design);
  const curves = shape && outlineOf(shape);
  return curves ? { ok: true, input, curves } : refused("unusable");
}

const reach = (curves: readonly Curve[], point: Flat) => Math.min(...curves.map((curve) => distanceTo(curve, point)));

/** Offset through a place on the sheet: it gives the distance, and the side whose outline passes nearest to it. */
export function offsetThrough(mode: OffsetDraft, point: Flat): OffsetDraft {
  const away = reach(mode.curves, point);
  if (!(away > SAME)) return mode;
  const through = { ...mode, distance: sizeIn(away, mode.draft.base.design.units), issue: undefined };
  const [nearest] = sidesOf(mode)
    .map((side) => {
      const outcome = offsetOf({ ...through, side });
      return { side, gap: outcome.ok ? reach(outcome.curves, point) : Number.POSITIVE_INFINITY };
    })
    .sort((a, b) => a.gap - b.gap);
  return nearest && Number.isFinite(nearest.gap) ? { ...through, side: nearest.side } : through;
}

/** Whether the sketch is already saved just as it is drawn. */
export function saved({ draft, source }: OffsetDraft) {
  const before = draft.step && sketchInputOf(draft.step);
  return !!before && JSON.stringify(before) === JSON.stringify(source);
}
