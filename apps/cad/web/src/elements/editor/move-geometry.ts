import type { Design } from "../../design/design";
import { evaluate } from "../../design/formula/evaluate";
import { difference, finite, length } from "../../engine/flat";
import { SAME } from "../../engine/outline";
import { BEZIER_FIELDS, type BezierSegment } from "../../sketch/path";
import { readSketch, type SketchInput, type SketchShape } from "../../sketch/sketch";
import { lengthText } from "./path-draft";
import { literalCoordinate } from "./rectangle-draft";
import type { Corner } from "./sketch-input";

type Axis = 0 | 1;
const axisOf = (field: string): Axis => (field.endsWith("X") ? 0 : 1);

function available(input: SketchInput, axis: Axis) {
  if (!literalCoordinate(axis === 0 ? input.x : input.y)) return false;
  if (input.shape !== "path") return true;
  const fields = BEZIER_FIELDS.filter((name) => axisOf(name) === axis);
  return input.segments.every(
    (segment) => segment.kind !== "bezier" || fields.every((name) => literalCoordinate(segment[name])),
  );
}

/** The whole outline moves together. A formula in even one absolute handle fixes its axis. */
export function freeCoordinates(input: SketchInput): readonly [boolean, boolean] {
  if (input.shape === "rectangle" && input.anchor) return [false, false];
  if (input.links?.some((link) => link.kind !== "equalRadius" && link.kind !== "tangent")) return [false, false];
  return [available(input, 0), available(input, 1)];
}

function moveBezier(segment: BezierSegment<string>, delta: Corner) {
  const moved = { ...segment };
  for (const field of BEZIER_FIELDS) {
    const shift = delta[axisOf(field)];
    if (!shift) continue;
    // Only literal coordinates can reach this branch.
    const place = evaluate(segment[field], "length", new Map());
    if (!place.ok) return undefined;
    moved[field] = lengthText(place.value + shift);
  }
  return moved;
}

function position(input: SketchInput, original: SketchShape, [dx, dy]: Corner) {
  // A linked seed may differ on both axes from its displayed center, even for a one-axis drag.
  const tangent = input.links?.some((link) => link.kind === "tangent");
  const x = dx || (tangent && literalCoordinate(input.x)) ? lengthText(original.x + dx) : input.x;
  const y = dy || (tangent && literalCoordinate(input.y)) ? lengthText(original.y + dy) : input.y;
  return { x, y };
}

function translate(input: SketchInput, original: SketchShape, delta: Corner): SketchInput | undefined {
  const { x, y } = position(input, original, delta);
  if (input.shape !== "path") return { ...input, x, y };
  const segments = input.segments.map((segment) => (segment.kind === "bezier" ? moveBezier(segment, delta) : segment));
  if (!segments.every((segment) => segment !== undefined)) return undefined;
  return { ...input, x, y, segments };
}

function allowedMotion(input: SketchInput, delta: Corner) {
  const [across, up] = freeCoordinates(input);
  const allowed: Corner = [across ? delta[0] : 0, up ? delta[1] : 0];
  return finite(delta) && length(allowed) > SAME ? allowed : undefined;
}

/** Resolve against the original position, not an earlier drag frame or a pre-tangency seed. */
export function moveGeometry(input: SketchInput, design: Design, delta: Corner) {
  const allowed = allowedMotion(input, delta);
  if (!allowed) return undefined;
  const original = readSketch(input, design);
  if (!original) return undefined;
  const moved = translate(input, original, allowed);
  if (!moved) return undefined;
  const shape = readSketch(moved, design);
  if (!shape) return undefined;
  const actual = difference([shape.x, shape.y], [original.x, original.y]);
  if (!finite(actual) || length(actual) <= SAME) return undefined;
  return { input: moved, shape };
}
