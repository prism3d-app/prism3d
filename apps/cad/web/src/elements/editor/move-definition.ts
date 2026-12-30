import type { Design } from "../../design/design";
import { namesIn } from "../../design/formula/evaluate";
import { parameterValues } from "../../design/formula/parameters";
import { type LineAt, readLineSegment } from "../../sketch/line";
import type { PathAt } from "../../sketch/path";
import { readRelations } from "../../sketch/relations";
import type { SketchInput } from "../../sketch/sketch";
import { lineDimensionsFixed } from "../../sketch/solve-lines";
import { freeCoordinates, moveGeometry } from "./move-geometry";
import type { Corner } from "./sketch-input";

export const moveLabels = {
  translate: "Position can move",
  across: "Across only",
  up: "Up only",
  tangent: "Move along the tangent",
  fixed: "Position fixed",
  defined: "Fully defined",
  conflict: "Constraint conflict",
} as const;
export type Movement = keyof typeof moveLabels;

function chainFixed(input: LineAt<string> | PathAt<string>, design: Design) {
  const params = parameterValues(design.parameters);
  if (!params.ok) return false;
  const relations = readRelations(input, params.values);
  const segments = input.segments.map((segment) =>
    "length" in segment ? readLineSegment(segment, params.values) : undefined,
  );
  if (!relations || !segments.every((s) => s !== undefined)) return false;
  return lineDimensionsFixed(segments, relations);
}

/** Only claim full definition when both position and all independent sizes and directions are fixed. */
function dimensionsFixed(input: SketchInput, design: Design) {
  if (input.shape === "rectangle")
    return input.driving === "both" || (!!input.equalSides && input.driving === input.equalSides);
  if (input.shape === "circle")
    return !!input.links?.some((link) => link.kind === "equalRadius") || namesIn(input.diameter).size > 0;
  return "segments" in input && chainFixed(input, design);
}

// Use the actual solver at a tangent, including finite segments, arc sweeps and other links.
const directions: readonly Corner[] = [
  [0.001, 0],
  [-0.001, 0],
  [0, 0.001],
  [0, -0.001],
];
export function movement(input: SketchInput, design: Design): Movement {
  const [across, up] = freeCoordinates(input);
  if (!across && !up) return dimensionsFixed(input, design) ? "defined" : "fixed";
  if (input.links?.some((link) => link.kind === "tangent"))
    return directions.some((delta) => moveGeometry(input, design, delta)) ? "tangent" : "fixed";
  if (!across) return "up";
  return up ? "translate" : "across";
}

export function canMove(state: Movement) {
  return state !== "defined" && state !== "fixed" && state !== "conflict";
}
