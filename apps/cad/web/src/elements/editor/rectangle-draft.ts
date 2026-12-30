import type { Design } from "../../design/design";
import { readRectangle } from "../../sketch/rectangle";
import { readSketch } from "../../sketch/sketch";
import { type Corner, type Field, type SizedInput, sizeIn, unitInput, withUnit } from "./sketch-input";
import type { Draft } from "./sketch-workspace";

type Rectangle = Extract<SizedInput, { shape: "rectangle" }>;

export function editedSize(input: SizedInput, field: Field, value: string): SizedInput {
  if (input.shape !== "rectangle") return { ...input, [field]: value };
  if (field !== "width" && field !== "height") return input.anchor ? input : { ...input, [field]: value };
  return drive(input, field, value);
}

function drive(input: Rectangle, field: "width" | "height", value: string): Rectangle {
  if (input.equalSides) return { ...input, width: value, height: value, driving: input.equalSides };
  const { driving, ...rest } = input;
  const other = field === "width" ? "height" : "width";
  const keep = driving === other || driving === "both";
  const changed = { ...rest, [field]: value };
  if (!value.trim()) return keep ? { ...changed, driving: other } : changed;
  return { ...changed, driving: keep ? "both" : field };
}

/** The pointer chooses the quadrant and any extents that weren't typed. */
export function opposite(input: Rectangle, [ax, ay]: Corner, [bx, by]: Corner, design: Design) {
  const { units } = design;
  const { driving } = input;
  const sized = {
    ...input,
    x: sizeIn(ax, units),
    y: sizeIn(ay, units),
    width: driving === "both" || driving === "width" ? withUnit(input.width, units) : sizeIn(Math.abs(bx - ax), units),
    height:
      driving === "both" || driving === "height" ? withUnit(input.height, units) : sizeIn(Math.abs(by - ay), units),
  };
  const shape = readRectangle(sized, design);
  if (!shape) return undefined;
  return {
    ...sized,
    x: bx < ax ? sizeIn(ax - shape.width, units) : sized.x,
    y: by < ay ? sizeIn(ay - shape.height, units) : sized.y,
  };
}

// A pointer move must not silently replace a coordinate expression with a number.
const coordinate = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)\s*(?:mm|cm|in)?$/;
export const literalCoordinate = (source: string) => coordinate.test(source.trim());
export const movable = (input: Rectangle) => !input.anchor && literalCoordinate(input.x) && literalCoordinate(input.y);

export function changeAnchor(input: Rectangle): Rectangle {
  const { anchor, ...rest } = input;
  return anchor ? rest : { ...rest, anchor: "origin", x: "0 mm", y: "0 mm" };
}

export function originInView([left, top, width, height]: Draft["area"], shape: ReturnType<typeof readSketch>) {
  return (
    shape?.shape === "rectangle" &&
    left <= 0 &&
    top <= -shape.height &&
    left + width >= shape.width &&
    top + height >= 0
  );
}

/** Resolve each frame from the original corner, never from a rounded preview. */
export function translated({ input, base: { design } }: Draft, delta: Corner) {
  if (input.shape !== "rectangle" || !movable(input)) return undefined;
  const sized = unitInput(input, design.units);
  const shape = readSketch(sized, design);
  if (!shape) return undefined;
  const x = delta[0] === 0 ? input.x : sizeIn(shape.x + delta[0], design.units);
  const y = delta[1] === 0 ? input.y : sizeIn(shape.y + delta[1], design.units);
  const moved = { ...input, x, y };
  return readSketch(unitInput(moved, design.units), design) && moved;
}

export function definition(input: Rectangle) {
  const { driving, anchor } = input;
  if (!anchor && !movable(input)) return "formula";
  const sized = driving === "both" || (input.equalSides && driving === input.equalSides);
  if (!anchor) return sized ? "translate" : "free";
  return sized ? "defined" : "resize";
}

export function freedom(input: Rectangle) {
  const size = input.driving === "width" ? "Height" : input.driving === "height" ? "Width" : "Size";
  return {
    formula: "Position uses a formula",
    translate: "Position can move",
    free: `${size} and position can change`,
    defined: "Fully defined",
    resize: `${size} can change`,
  }[definition(input)];
}
