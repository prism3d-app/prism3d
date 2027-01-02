import type { Design, Step, Units } from "../../design/design";
import { unit } from "../../design/formula/quantity";
import type { FaceReference } from "../../design/references";
import type { Plane } from "../../engine/engine";
import { CONSTRUCTION_SKETCH_VERSION } from "../../sketch/construction";
import { LINE_CONSTRAINT_VERSION } from "../../sketch/line";
import { LINK_VERSION } from "../../sketch/links";
import { BEZIER_SKETCH_VERSION } from "../../sketch/path";
import { PLANE_SKETCH_VERSION } from "../../sketch/placement";
import { MAX_POLYGON_SIDES, MIN_POLYGON_SIDES } from "../../sketch/polygon";
import { PROJECTION_SKETCH_VERSION } from "../../sketch/projection";
import { RECTANGLE_CONSTRAINT_VERSION } from "../../sketch/rectangle";
import { RELATION_VERSION } from "../../sketch/relations";
import { ROUND_SKETCH_VERSION } from "../../sketch/round";
import { type SketchInput, writeSketchInput } from "../../sketch/sketch";

export type Corner = readonly [x: number, y: number];
export type Shape = SketchInput["shape"];
/** A path is drawn with one tool for each kind of segment. */
export type Tool = Shape | "curve";
export type SizedInput = Exclude<SketchInput, { shape: "line" | "path" }>;
export type LineInput = Extract<SketchInput, { shape: "line" }>;
export type Field = "x" | "y" | "width" | "height" | "diameter" | "spacing" | "angle" | "sides" | "radius";

const bareNumber = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;
export const withUnit = (text: string, units: Units | "deg") =>
  bareNumber.test(text.trim()) ? `${text.trim()} ${units}` : text;

export const tools = {
  rectangle: "Rectangle",
  circle: "Circle",
  polygon: "Polygon",
  slot: "Slot",
  line: "Line",
  path: "Center arc",
  curve: "Bézier curve",
} as const;

function outlineVersion(input: SketchInput) {
  if (input.shape === "path" && input.segments.some(({ kind }) => kind === "bezier")) return BEZIER_SKETCH_VERSION;
  return "rounds" in input && input.rounds?.length ? ROUND_SKETCH_VERSION : 0;
}

function constraintVersion(input: SketchInput) {
  if (input.shape === "rectangle" && (input.driving || input.anchor)) return RECTANGLE_CONSTRAINT_VERSION;
  if ("segments" in input && input.segments.some((segment) => "axis" in segment || "driving" in segment))
    return LINE_CONSTRAINT_VERSION;
  return undefined;
}

/** The first sketch version that can save what was drawn. */
function neededVersion(input: SketchInput) {
  if (input.links) return LINK_VERSION;
  if ("equalSides" in input || "relations" in input) return RELATION_VERSION;
  const constrained = constraintVersion(input);
  if (constrained) return constrained;
  if (input.projections?.length) return PROJECTION_SKETCH_VERSION;
  if (input.construction?.length) return CONSTRUCTION_SKETCH_VERSION;
  if (input.placement) return PLANE_SKETCH_VERSION;
  return outlineVersion(input);
}

export function sketchCommand(input: SketchInput, design: Design, step?: Step, before?: string) {
  if (step) {
    const version = neededVersion(input);
    if (step.version < version) return { type: "step.change", step: step.id, version, input: writeSketchInput(input) };
    return { type: "step.change", step: step.id, input: writeSketchInput(input, step) };
  }
  const names = new Set(design.steps.map(({ name }) => name));
  let number = 1;
  while (names.has(`Sketch ${number}`)) number++;
  return {
    type: "step.add",
    step: "sketch",
    name: `Sketch ${number}`,
    input: writeSketchInput(input),
    ...(before && { before }),
  };
}

/** What a sketch keeps when its shape is started again. */
export type Kept = Pick<SketchInput, "placement" | "construction" | "projections">;
export const keptOf = ({ placement, construction, projections }: Kept = {}) => ({
  ...(placement && { placement }),
  ...(construction && { construction }),
  ...(projections && { projections }),
});

export function emptySketch(shape: SizedInput["shape"], plane: Plane, face?: FaceReference, kept?: Kept): SizedInput {
  const origin = { plane, x: "0", y: "0", ...(face && { face }), ...keptOf(kept) };
  if (shape === "polygon") return { ...origin, shape, sides: "6", radius: "", angle: "0" };
  if (shape === "slot") return { ...origin, shape, spacing: "", width: "", angle: "0" };
  return shape === "circle" ? { ...origin, shape, diameter: "" } : { ...origin, shape, width: "", height: "" };
}

export function unitInput(input: SizedInput, units: Units): SizedInput {
  const at = { x: withUnit(input.x, units), y: withUnit(input.y, units) };
  if (input.shape === "polygon")
    return { ...input, ...at, radius: withUnit(input.radius, units), angle: withUnit(input.angle, "deg") };
  if (input.shape === "slot") {
    const { spacing, width, angle } = input;
    return {
      ...input,
      ...at,
      spacing: withUnit(spacing, units),
      width: withUnit(width, units),
      angle: withUnit(angle, "deg"),
    };
  }
  return input.shape === "circle"
    ? { ...input, ...at, diameter: withUnit(input.diameter, units) }
    : { ...input, ...at, width: withUnit(input.width, units), height: withUnit(input.height, units) };
}

export function sizingIssue(input: SizedInput) {
  if (input.shape === "polygon")
    return `Enter a positive corner radius, valid coordinates and angle, and a whole side count from ${MIN_POLYGON_SIDES} to ${MAX_POLYGON_SIDES}.`;
  if (input.shape === "slot")
    return "Enter valid coordinates and angle, and a center spacing and width greater than zero.";
  if (input.shape === "circle") return "Enter valid coordinates and a diameter greater than zero.";
  return input.rounds?.length
    ? "Enter valid coordinates and dimensions that still leave room for the rounded corners."
    : "Enter valid coordinates and a width and height greater than zero.";
}

export function sizeIn(mm: number, units: Units) {
  return `${Number((mm / (unit(units)?.value ?? 1)).toFixed(4))} ${units}`;
}

/** The first pick locates the center or a corner; it does not place a profile yet. */
export function atPoint(input: SizedInput, [x, y]: Corner, units: Units): SizedInput {
  const position = { x: sizeIn(x, units), y: sizeIn(y, units) };
  if (input.shape === "rectangle") return { ...input, ...position };
  if (input.shape === "polygon") return { ...input, ...position, radius: "", angle: "0" };
  return { ...emptySketch(input.shape, input.plane, input.face, input), ...position };
}

const degrees = new Intl.NumberFormat("en-US", { useGrouping: false, maximumFractionDigits: 10 });

export function byPoints(
  input: Extract<SizedInput, { shape: "polygon" | "circle" }>,
  [ax, ay]: Corner,
  [bx, by]: Corner,
  units: Units,
): SizedInput {
  if (input.shape === "polygon") {
    return {
      ...input,
      x: sizeIn(ax, units),
      y: sizeIn(ay, units),
      radius: sizeIn(Math.hypot(bx - ax, by - ay), units),
      angle: `${degrees.format((Math.atan2(by - ay, bx - ax) * 180) / Math.PI)} deg`,
    };
  }
  return {
    ...input,
    x: sizeIn(ax, units),
    y: sizeIn(ay, units),
    diameter: sizeIn(2 * Math.hypot(bx - ax, by - ay), units),
  };
}
