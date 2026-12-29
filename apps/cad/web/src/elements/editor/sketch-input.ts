import type { Design, Step, Units } from "../../design/design";
import { unit } from "../../design/formula/quantity";
import type { FaceReference } from "../../design/references";
import type { Plane } from "../../engine/engine";
import { type SketchInput, writeSketchInput } from "../../sketch/sketch";

export type Corner = readonly [x: number, y: number];
export type Shape = SketchInput["shape"];
export type Field = "x" | "y" | "width" | "height" | "diameter";

const bareNumber = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;
export const withUnit = (text: string, units: Units) =>
  bareNumber.test(text.trim()) ? `${text.trim()} ${units}` : text;

export const tools = { rectangle: "Rectangle", circle: "Circle" } as const;

export function sketchCommand(input: SketchInput, design: Design, step?: Step) {
  const saved = writeSketchInput(input, step);
  if (step) return { type: "step.change", step: step.id, input: saved };
  const names = new Set(design.steps.map(({ name }) => name));
  let number = 1;
  while (names.has(`Sketch ${number}`)) number++;
  return { type: "step.add", step: "sketch", name: `Sketch ${number}`, input: saved };
}

export function emptySketch(shape: Shape, plane: Plane, face?: FaceReference): SketchInput {
  const origin = { plane, x: "0", y: "0", ...(face && { face }) };
  return shape === "circle" ? { ...origin, shape, diameter: "" } : { ...origin, shape, width: "", height: "" };
}

export function unitInput(input: SketchInput, units: Units): SketchInput {
  const at = { x: withUnit(input.x, units), y: withUnit(input.y, units) };
  return input.shape === "circle"
    ? { ...input, ...at, diameter: withUnit(input.diameter, units) }
    : { ...input, ...at, width: withUnit(input.width, units), height: withUnit(input.height, units) };
}

export function sizeIn(mm: number, units: Units) {
  return `${Number((mm / (unit(units)?.value ?? 1)).toFixed(4))} ${units}`;
}

/** The first pick locates the center or a corner; it does not place a profile yet. */
export function atPoint(input: SketchInput, [x, y]: Corner, units: Units): SketchInput {
  return { ...emptySketch(input.shape, input.plane, input.face), x: sizeIn(x, units), y: sizeIn(y, units) };
}

export function byPoints(input: SketchInput, [ax, ay]: Corner, [bx, by]: Corner, units: Units): SketchInput {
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
