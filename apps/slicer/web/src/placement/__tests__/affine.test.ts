import { expect, test } from "bun:test";
import { IDENTITY, place, type Transform } from "../../../../../../shared/web/src/viewport/geometry";
import { composePlacement, correctedBounds, invertPlacement } from "../affine";

test("a draft in the new placement can undo its prior shear and offset exactly", () => {
  const current: Transform = [
    [-2, 0, 0],
    [1, 4, 0],
    [0, 1, 2],
    [7, -9, 3],
  ];
  const desired: Transform = [
    [0, 2, 0],
    [1, 0, 0],
    [0, 0, 2],
    [1, 4, 3],
  ];
  const inverse = invertPlacement(current);
  if (!inverse) throw new Error("Expected invertible placement");
  expect(composePlacement(inverse, current)).toEqual(IDENTITY);
  expect(place(place([2, 3, 4], current), composePlacement(desired, inverse))).toEqual(place([2, 3, 4], desired));
});

test("a singular placement has no inverse, and a mirrored bound remains ordered", () => {
  expect(
    invertPlacement([
      [1, 0, 0],
      [1, 0, 0],
      [0, 0, 1],
      [0, 0, 0],
    ]),
  ).toBeUndefined();
  expect(
    correctedBounds(
      [
        [1, 2, 0],
        [5, 3, 2],
      ],
      [
        [0, 1, 0],
        [1, 0, 0],
        [0, 0, 2],
        [12, -3, 1],
      ],
    ),
  ).toEqual([
    [14, -2, 1],
    [15, 2, 5],
  ]);
});
