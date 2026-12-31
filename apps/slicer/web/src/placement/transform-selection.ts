import {
  type Bounds,
  center,
  corners,
  IDENTITY,
  place,
  subtract,
  type Transform,
  unionBounds,
  type Vector,
} from "../../../../../shared/web/src/viewport/geometry";
import { composePlacement } from "./affine";

export interface SelectedOccurrence {
  /** Maps the occurrence's local geometry to the active plate. */
  readonly transform: Transform;
  /** Bounds of the already placed occurrence, in plate-local millimetres. */
  readonly bounds: Bounds;
}

export type PlateTransformEdit =
  | { readonly type: "translate"; readonly deltaMm: Vector }
  | { readonly type: "rotate"; readonly degrees: Vector }
  | { readonly type: "scale"; readonly factors: Vector }
  | { readonly type: "lay-flat" | "turn"; readonly correction: Transform };

type TransformSelectionResult =
  | { readonly status: "ready"; readonly transforms: readonly Transform[] }
  | { readonly status: "refused"; readonly reason: "empty-selection" | "invalid-edit" }
  | {
      readonly status: "refused";
      readonly reason: "invalid-bounds" | "invalid-transform" | "invalid-result";
      readonly index: number;
    };

// Match the numeric envelope of the 3MF reader, not any printer's build volume.
const MAX_COORDINATE_MM = 10_000_000;
const MAX_LINEAR_COEFFICIENT = 10_000_000;
// The control needs at most a full turn per axis. Reject excessive input rather than silently wrapping it.
const MAX_ROTATION_DEGREES = 360;
// A wide, reciprocal range for a single edit, with a floor to avoid near-zero scale input.
const MAX_SCALE_FACTOR = 1_000_000;
const MIN_SCALE_FACTOR = 1 / MAX_SCALE_FACTOR;

function within(vector: Vector, limit: number) {
  return vector.every((value) => Math.abs(value) <= limit);
}

function validBounds([min, max]: Bounds) {
  return (
    within(min, MAX_COORDINATE_MM) &&
    within(max, MAX_COORDINATE_MM) &&
    min[0] <= max[0] &&
    min[1] <= max[1] &&
    min[2] <= max[2]
  );
}

function boundedPlacement([x, y, z, origin]: Transform) {
  return (
    within(x, MAX_LINEAR_COEFFICIENT) &&
    within(y, MAX_LINEAR_COEFFICIENT) &&
    within(z, MAX_LINEAR_COEFFICIENT) &&
    within(origin, MAX_COORDINATE_MM)
  );
}

function handedness([[a, b, c], [d, e, f], [g, h, i]]: Transform) {
  return Math.sign(a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g));
}

function occurrenceIssue({ bounds, transform }: SelectedOccurrence) {
  if (!validBounds(bounds)) return "invalid-bounds";
  if (!boundedPlacement(transform) || handedness(transform) === 0) return "invalid-transform";
  return null;
}

function sinCos(degrees: number): readonly [sin: number, cos: number] {
  const radians = (degrees * Math.PI) / 180;
  const sine = Math.sin(radians);
  const cosine = Math.cos(radians);
  // Exact quarter turns (including full turns) do not introduce drift into axis-aligned placements.
  return degrees % 90 === 0 ? [Math.round(sine), Math.round(cosine)] : [sine, cosine];
}

export function rotation([x, y, z]: Vector): Transform {
  const [sx, cx] = sinCos(x);
  const [sy, cy] = sinCos(y);
  const [sz, cz] = sinCos(z);
  const zero = IDENTITY[3];
  const aboutX: Transform = [[1, 0, 0], [0, cx, sx], [0, -sx, cx], zero];
  const aboutY: Transform = [[cy, 0, -sy], [0, 1, 0], [sy, 0, cy], zero];
  const aboutZ: Transform = [[cz, sz, 0], [-sz, cz, 0], [0, 0, 1], zero];
  return composePlacement(aboutZ, composePlacement(aboutY, aboutX));
}

function editMatrix(edit: PlateTransformEdit): Transform | null {
  switch (edit.type) {
    case "translate":
      return within(edit.deltaMm, MAX_COORDINATE_MM) ? [IDENTITY[0], IDENTITY[1], IDENTITY[2], edit.deltaMm] : null;
    case "rotate":
      return within(edit.degrees, MAX_ROTATION_DEGREES) ? rotation(edit.degrees) : null;
    case "lay-flat":
    case "turn":
      return boundedPlacement(edit.correction) ? edit.correction : null;
    case "scale": {
      const [x, y, z] = edit.factors;
      if (!edit.factors.every((factor) => MIN_SCALE_FACTOR <= factor && factor <= MAX_SCALE_FACTOR)) return null;
      return [[x, 0, 0], [0, y, 0], [0, 0, z], IDENTITY[3]];
    }
    default: {
      const unreachable: never = edit;
      throw new Error(`Unknown plate transform edit: ${unreachable}`);
    }
  }
}

function resultFits(placement: Transform, { transform, bounds }: SelectedOccurrence, edit: Transform) {
  return (
    boundedPlacement(placement) &&
    handedness(placement) === handedness(transform) &&
    corners(bounds).every((point) => within(place(point, edit), MAX_COORDINATE_MM))
  );
}

/** The same pivot correction is used for a transient drag preview and its committed edit. */
export function plateSpaceEdit(edit: PlateTransformEdit, bounds: Bounds): Transform | null {
  const matrix = editMatrix(edit);
  if (!matrix || edit.type === "translate" || "correction" in edit) return matrix;
  const pivot = center(bounds);
  return [matrix[0], matrix[1], matrix[2], subtract(pivot, place(pivot, matrix))];
}

/** Apply one plate-space edit after all existing placements. Results correspond to the input order. */
export function transformSelection(
  selected: readonly SelectedOccurrence[],
  edit: PlateTransformEdit,
): TransformSelectionResult {
  const [first] = selected;
  if (!first) return { status: "refused", reason: "empty-selection" };
  let bounds = first.bounds;
  for (const [index, occurrence] of selected.entries()) {
    const reason = occurrenceIssue(occurrence);
    if (reason) return { status: "refused", reason, index };
    bounds = unionBounds(bounds, occurrence.bounds);
  }

  const plateEdit = plateSpaceEdit(edit, bounds);
  if (!plateEdit) return { status: "refused", reason: "invalid-edit" };
  const transforms: Transform[] = [];
  for (const [index, occurrence] of selected.entries()) {
    const placement = composePlacement(plateEdit, occurrence.transform);
    if (!resultFits(placement, occurrence, plateEdit)) return { status: "refused", reason: "invalid-result", index };
    transforms.push(placement);
  }
  return { status: "ready", transforms };
}
