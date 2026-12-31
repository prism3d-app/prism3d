import { expect, test } from "bun:test";
import {
  type Bounds,
  IDENTITY,
  place,
  type Transform,
  type Vector,
} from "../../../../../../shared/web/src/viewport/geometry";
import { type PlateTransformEdit, type SelectedOccurrence, transformSelection } from "../transform-selection";

function placement(x: Vector, y: Vector, z: Vector, origin: Vector): Transform {
  return [x, y, z, origin];
}

function frozen(occurrence: SelectedOccurrence) {
  for (const tuple of [...occurrence.bounds, ...occurrence.transform]) Object.freeze(tuple);
  Object.freeze(occurrence.transform);
  Object.freeze(occurrence.bounds);
  return Object.freeze(occurrence);
}

// A rotated, anisotropic placement with a local box [1,0,0] .. [3,3,2].
const first = frozen({
  transform: placement([0, 2, 0], [-1, 0, 0], [0, 0, 3], [12, 4, 2]),
  bounds: [
    [9, 6, 2],
    [12, 10, 8],
  ],
});
// A mirrored placement with a local box [1,-1,0] .. [4,1,4].
const second = frozen({
  transform: placement([-2, 0, 0], [0, 3, 0], [0, 0, 1], [23, 15, -1]),
  bounds: [
    [15, 12, -1],
    [21, 18, 3],
  ],
});
const sibling = frozen({
  transform: placement([1, 0, 0], [0, 1, 0], [0, 0, 1], [110, 120, 0]),
  bounds: [
    [110, 120, 0],
    [112, 125, 6],
  ],
});

// Reverse selection order relative to the plate. The selected AABB center is [15,12,3.5].
const plate: readonly [SelectedOccurrence, SelectedOccurrence, SelectedOccurrence] = Object.freeze([
  first,
  sibling,
  second,
]);
const selection = Object.freeze([plate[2], plate[0]]);

test("a signed translation uses plate axes and returns only the selected occurrences in input order", () => {
  expect(transformSelection(selection, { type: "translate", deltaMm: [-4, 11, 0.5] })).toEqual({
    status: "ready",
    transforms: [
      placement([-2, 0, 0], [0, 3, 0], [0, 0, 1], [19, 26, -0.5]),
      placement([0, 2, 0], [-1, 0, 0], [0, 0, 3], [8, 15, 2.5]),
    ],
  });
  expect(plate[1]).toBe(sibling);
  expect(sibling.transform[3]).toEqual([110, 120, 0]);
});

test("selected parts orbit one bounds center while their existing bases turn with them", () => {
  expect(transformSelection(selection, { type: "rotate", degrees: [0, 0, 90] })).toEqual({
    status: "ready",
    transforms: [
      placement([0, -2, 0], [-3, 0, 0], [0, 0, 1], [12, 20, -1]),
      placement([-2, 0, 0], [0, -1, 0], [0, 0, 3], [23, 9, 2]),
    ],
  });
});

test("one part rotates around its own placed bounds, in X then Y then Z plate order", () => {
  expect(transformSelection([first], { type: "rotate", degrees: [90, 90, 90] })).toEqual({
    status: "ready",
    transforms: [placement([0, 2, 0], [0, 0, 1], [3, 0, 0], [7.5, 4, 3.5])],
  });
});

test("negative non-quarter angles follow the right-hand rule without rounding away the angle", () => {
  const flat: SelectedOccurrence = {
    transform: IDENTITY,
    bounds: [
      [-2, -1, 7],
      [2, 1, 7],
    ],
  };
  const result = transformSelection([flat], { type: "rotate", degrees: [0, 0, -30] });
  if (result.status !== "ready" || !result.transforms[0]) throw new Error("Expected a rotated placement");
  const [x, y, z] = place([2, 0, 7], result.transforms[0]);
  expect(x).toBeCloseTo(Math.sqrt(3), 12);
  expect(y).toBeCloseTo(-1, 12);
  expect(z).toBe(7);
});

test("uniform scaling doubles each part's size and displacement from the same 3D group center", () => {
  expect(transformSelection(selection, { type: "scale", factors: [2, 2, 2] })).toEqual({
    status: "ready",
    transforms: [
      placement([-4, 0, 0], [0, 6, 0], [0, 0, 2], [31, 18, -5.5]),
      placement([0, 4, 0], [-2, 0, 0], [0, 0, 6], [9, -4, 0.5]),
    ],
  });
});

test("per-axis scaling acts in plate space even if a part's basis is rotated or mirrored", () => {
  expect(transformSelection(selection, { type: "scale", factors: [2, 0.5, 3] })).toEqual({
    status: "ready",
    transforms: [
      placement([-4, 0, 0], [0, 1.5, 0], [0, 0, 3], [31, 13.5, -10]),
      placement([0, 1, 0], [-2, 0, 0], [0, 0, 9], [9, 8, -1]),
    ],
  });
});

test("plate-axis scaling preserves a non-orthogonal result instead of decomposing it", () => {
  const diagonal: SelectedOccurrence = {
    transform: placement([1, 1, 0], [-1, 1, 0], [0, 0, 1], [0, 0, 0]),
    bounds: [
      [-4, 0, 0],
      [2, 6, 1],
    ],
  };
  expect(transformSelection([diagonal], { type: "scale", factors: [2, 1, 1] })).toEqual({
    status: "ready",
    transforms: [placement([2, 1, 0], [-2, 1, 0], [0, 0, 1], [1, 0, 0])],
  });
});

const neutralEdits: readonly PlateTransformEdit[] = [
  { type: "translate", deltaMm: [0, 0, 0] },
  { type: "rotate", degrees: [360, -360, 0] },
  { type: "scale", factors: [1, 1, 1] },
];
test.each(neutralEdits)("a neutral %p edit keeps the original placements exactly", (edit) => {
  expect(transformSelection(selection, edit)).toEqual({
    status: "ready",
    transforms: [second.transform, first.transform],
  });
});

test("an empty selection has no placement to edit", () => {
  expect(transformSelection([], { type: "translate", deltaMm: [0, 0, 0] })).toEqual({
    status: "refused",
    reason: "empty-selection",
  });
});

const invalidEdits: readonly PlateTransformEdit[] = [
  { type: "translate", deltaMm: [NaN, 0, 0] },
  { type: "translate", deltaMm: [0, -10_000_001, 0] },
  { type: "rotate", degrees: [0, Infinity, 0] },
  { type: "rotate", degrees: [0, 0, 360.01] },
  { type: "scale", factors: [1, 0, 1] },
  { type: "scale", factors: [-1, 1, 1] },
  { type: "scale", factors: [1, 1, NaN] },
  { type: "scale", factors: [1, Infinity, 1] },
  { type: "scale", factors: [0.000_000_9, 1, 1] },
  { type: "scale", factors: [1, 1, 1_000_001] },
];
test.each(invalidEdits)("invalid numeric edit %p is refused rather than clamped", (edit) => {
  expect(transformSelection(selection, edit)).toEqual({ status: "refused", reason: "invalid-edit" });
});

const invalidBounds: readonly { readonly bounds: Bounds }[] = [
  {
    bounds: [
      [0, 0, 0],
      [1, 2, Infinity],
    ],
  },
  {
    bounds: [
      [0, 3, 0],
      [1, 2, 3],
    ],
  },
  {
    bounds: [
      [-10_000_001, 0, 0],
      [1, 2, 3],
    ],
  },
];
test.each(invalidBounds)("invalid bounds %p refuse the entire group and name the input index", ({ bounds }) => {
  const result = transformSelection([first, { ...second, bounds }], { type: "rotate", degrees: [0, 0, 90] });
  expect(result).toEqual({ status: "refused", reason: "invalid-bounds", index: 1 });
});

const invalidTransforms: readonly { readonly transform: Transform }[] = [
  { transform: placement([1, 0, 0], [0, NaN, 0], [0, 0, 1], [0, 0, 0]) },
  { transform: placement([1, 0, 0], [1, 0, 0], [0, 0, 1], [0, 0, 0]) },
  { transform: placement([10_000_001, 0, 0], [0, 1, 0], [0, 0, 1], [0, 0, 0]) },
  { transform: placement([1, 0, 0], [0, 1, 0], [0, 0, 1], [0, 0, -Infinity]) },
];
test.each(invalidTransforms)("invalid existing placement %p is not passed through or repaired", ({ transform }) => {
  const result = transformSelection([{ ...first, transform }], { type: "translate", deltaMm: [1, 0, 0] });
  expect(result).toEqual({ status: "refused", reason: "invalid-transform", index: 0 });
});

test("a result with safe coefficients but bounds past the numeric ceiling refuses all parts; a valid retry works", () => {
  const nearLimit = frozen({
    transform: IDENTITY,
    bounds: [
      [9_999_995, 0, 0],
      [9_999_999, 1, 0],
    ],
  });
  const selected = Object.freeze([first, nearLimit]);
  expect(transformSelection(selected, { type: "translate", deltaMm: [2, 0, 0] })).toEqual({
    status: "refused",
    reason: "invalid-result",
    index: 1,
  });
  const retry = transformSelection(selected, { type: "translate", deltaMm: [1, 0, 0] });
  expect(retry).toEqual({
    status: "ready",
    transforms: [
      placement([0, 2, 0], [-1, 0, 0], [0, 0, 3], [13, 4, 2]),
      placement([1, 0, 0], [0, 1, 0], [0, 0, 1], [1, 0, 0]),
    ],
  });
});

test("positive scale bounds are inclusive, including for planar parts", () => {
  const flat: SelectedOccurrence = {
    transform: IDENTITY,
    bounds: [
      [-1, -1, 0],
      [1, 1, 0],
    ],
  };
  expect(transformSelection([flat], { type: "scale", factors: [1_000_000, 0.000_001, 1] })).toEqual({
    status: "ready",
    transforms: [placement([1_000_000, 0, 0], [0, 0.000_001, 0], [0, 0, 1], [0, 0, 0])],
  });
});

test("a finite permitted multiplier cannot produce an unrepresentable composed basis", () => {
  const stretched: SelectedOccurrence = {
    transform: placement([1, 0, 0], [0, 1, 0], [0, 0, 20], [0, 0, 0]),
    bounds: [
      [-1, -1, 0],
      [1, 1, 1],
    ],
  };
  expect(transformSelection([stretched], { type: "scale", factors: [1, 1, 1_000_000] })).toEqual({
    status: "refused",
    reason: "invalid-result",
    index: 0,
  });
});

test("a numerically singular result is refused even with positive scale factors", () => {
  const tiny: SelectedOccurrence = {
    transform: placement([1e-105, 0, 0], [0, 1e-105, 0], [0, 0, 1e-105], [0, 0, 0]),
    bounds: [
      [0, 0, 0],
      [1e-105, 1e-105, 1e-105],
    ],
  };
  expect(transformSelection([tiny], { type: "scale", factors: [0.000_001, 0.000_001, 0.000_001] })).toEqual({
    status: "refused",
    reason: "invalid-result",
    index: 0,
  });
});
