import type { Design, Step, Units } from "../../design/design";
import { unit } from "../../design/formula/quantity";
import type { FaceReference } from "../../design/references";
import type { Plane } from "../../engine/engine";
import { ROUND_SKETCH_VERSION } from "../../sketch/round";
import { type SketchInput, writeSketchInput } from "../../sketch/sketch";

export type Corner = readonly [x: number, y: number];
export type Shape = SketchInput["shape"];
export type SizedInput = Exclude<SketchInput, { shape: "line" | "path" }>;
export type LineInput = Extract<SketchInput, { shape: "line" }>;
export type Field = "x" | "y" | "width" | "height" | "diameter" | "spacing" | "angle";

const bareNumber = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;
export const withUnit = (text: string, units: Units | "deg") =>
  bareNumber.test(text.trim()) ? `${text.trim()} ${units}` : text;

export const tools = {
  rectangle: "Rectangle",
  circle: "Circle",
  slot: "Slot",
  line: "Line",
  path: "Center arc",
} as const;

export function sketchCommand(input: SketchInput, design: Design, step?: Step) {
  if (step) {
    if (step.version < ROUND_SKETCH_VERSION && "rounds" in input && input.rounds?.length)
      return { type: "step.change", step: step.id, version: ROUND_SKETCH_VERSION, input: writeSketchInput(input) };
    return { type: "step.change", step: step.id, input: writeSketchInput(input, step) };
  }
  const names = new Set(design.steps.map(({ name }) => name));
  let number = 1;
  while (names.has(`Sketch ${number}`)) number++;
  return { type: "step.add", step: "sketch", name: `Sketch ${number}`, input: writeSketchInput(input) };
}

export function emptySketch(shape: SizedInput["shape"], plane: Plane, face?: FaceReference): SizedInput {
  const origin = { plane, x: "0", y: "0", ...(face && { face }) };
  if (shape === "slot") return { ...origin, shape, spacing: "", width: "", angle: "0" };
  return shape === "circle" ? { ...origin, shape, diameter: "" } : { ...origin, shape, width: "", height: "" };
}

export function unitInput(input: SizedInput, units: Units): SizedInput {
  const at = { x: withUnit(input.x, units), y: withUnit(input.y, units) };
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
  return { ...emptySketch(input.shape, input.plane, input.face), x: sizeIn(x, units), y: sizeIn(y, units) };
}

export function byPoints(
  input: Exclude<SizedInput, { shape: "slot" }>,
  [ax, ay]: Corner,
  [bx, by]: Corner,
  units: Units,
): SizedInput {
  if (input.shape === "circle") {
    return {
      ...input,
      x: sizeIn(ax, units),
      y: sizeIn(ay, units),
      diameter: sizeIn(2 * Math.hypot(bx - ax, by - ay), units),
    };
  }
  return {
    ...input,
    x: sizeIn(Math.min(ax, bx), units),
    y: sizeIn(Math.min(ay, by), units),
    width: sizeIn(Math.abs(bx - ax), units),
    height: sizeIn(Math.abs(by - ay), units),
  };
}
