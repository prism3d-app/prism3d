import { expect, test } from "bun:test";
import type { Bounds } from "@prism3d/shared/viewport";
import type { PrintVolume } from "../../physical-target/catalog";
import { fillBounds } from "../fill";

const bed: PrintVolume = {
  outlineMm: [
    [10, 20],
    [46, 20],
    [46, 42],
    [10, 42],
  ],
  keepOutsMm: [],
  heightMm: 40,
};
function box(x: number, y: number, movable = true, height = 5) {
  const bounds: Bounds = [
    [x, y, 0],
    [x + 10, y + 10, height],
  ];
  return { bounds, movable };
}

test("copies reserve space for originals and use the same offset and clearance as Arrange", () => {
  expect(fillBounds([box(10, 20)], bed, 20)).toEqual({
    copies: [
      { part: 0, deltaMm: [12, 0] },
      { part: 0, deltaMm: [24, 0] },
      { part: 0, deltaMm: [0, 12] },
      { part: 0, deltaMm: [12, 12] },
      { part: 0, deltaMm: [24, 12] },
    ],
    limited: false,
  });
});

test("locked residents and excluded regions are reserved while multiple sources take turns", () => {
  const cut: PrintVolume = {
    ...bed,
    outlineMm: [
      [10, 20],
      [46, 20],
      [46, 42],
      [22, 42],
      [22, 30],
      [10, 30],
    ],
    keepOutsMm: [
      [
        [34, 32],
        [46, 32],
        [46, 42],
        [34, 42],
      ],
    ],
  };
  const parts = [box(10, 20), box(22, 20), box(34, 20, false)];
  const plan = fillBounds(parts, cut, 20);
  expect(plan).toEqual({ copies: [{ part: 0, deltaMm: [12, 12] }], limited: false });
  expect(fillBounds(parts, cut, 20)).toEqual(plan);
  expect(fillBounds(parts, bed, 20).copies.map(({ part }) => part)).toEqual([0, 1, 0]);
});

test("a copy budget returns only the verified prefix, not a claim that the bed is full", () => {
  expect(fillBounds([box(10, 20)], bed, 1)).toEqual({ copies: [{ part: 0, deltaMm: [12, 0] }], limited: true });
  expect(fillBounds([box(10, 20)], bed, 0)).toEqual({ copies: [], limited: true });
  expect(fillBounds([box(10, 20, true, 55)], bed, 20)).toEqual({ copies: [], limited: false });
});
