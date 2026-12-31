import { expect, test } from "bun:test";
import type { Vector } from "@prism3d/shared/viewport";
import { place } from "../../../../../../../shared/web/src/viewport/geometry";
import { composePlacement } from "../../../placement/affine";
import { rotation } from "../../../placement/transform-selection";
import { turnOnPlate } from "../placement-turn";

test.each([
  [
    [0, 0, 90],
    [90, 0, 0],
  ],
  [
    [0, 0, 300],
    [0, 0, 100],
  ],
  [
    [0, 0, -300],
    [0, 0, -100],
  ],
  [
    [0, 90, 0],
    [0, 0, 30],
  ],
  [
    [-16, -90, 67],
    [0, 0, 25],
  ],
  [
    [20, 30, 45],
    [0, 60, 0],
  ],
] as readonly (readonly [Vector, Vector])[])(
  "the fixed plate turn %j then %j round-trips through the inspector",
  (start, delta) => {
    const angles = turnOnPlate(start, delta);
    expect(angles.every((angle) => Math.abs(angle) <= 180)).toBe(true);
    const expected = composePlacement(rotation(delta), rotation(start));
    for (const point of [
      [0, 0, 1],
      [2, 3, 4],
      [-8, 1, 4],
    ] as const) {
      const [x, y, z] = place(point, expected);
      const observed = place(point, rotation(angles));
      expect(observed[0]).toBeCloseTo(x, 10);
      expect(observed[1]).toBeCloseTo(y, 10);
      expect(observed[2]).toBeCloseTo(z, 10);
    }
  },
);
