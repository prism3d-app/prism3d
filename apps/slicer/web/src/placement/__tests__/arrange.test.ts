import { expect, test } from "bun:test";
import type { Bounds } from "@prism3d/shared/viewport";
import type { PrintVolume } from "../../physical-target/catalog";
import { arrangeBounds } from "../arrange";

const bed: PrintVolume = {
  outlineMm: [
    [10, 20],
    [70, 20],
    [70, 50],
    [10, 50],
  ],
  keepOutsMm: [],
  heightMm: 40,
};

function box(x: number, y: number, width = 10, depth = 10, height = 5, movable = true) {
  const bounds: Bounds = [
    [x, y, 0],
    [x + width, y + depth, height],
  ];
  return { bounds, movable };
}

test("placement uses the machine origin, stable part order and clearance from reserved parts", () => {
  const parts = [box(10, 20, 10, 10, 5, false), box(40, 35), box(60, 35)];
  const expected: ReturnType<typeof arrangeBounds> = {
    placed: [
      { part: 1, at: [-18, -15] },
      { part: 2, at: [-26, -15] },
    ],
    unplaced: [],
  };
  expect(arrangeBounds(parts, bed)).toEqual(expected);
  expect(arrangeBounds(parts, bed)).toEqual(expected);
  expect(parts[0]?.bounds[0]).toEqual([10, 20, 0]);
});

test("offset concave boundaries and wholly enclosed keep-outs are not available to a bounding box", () => {
  const cut: PrintVolume = {
    outlineMm: [
      [10, 20],
      [70, 20],
      [70, 50],
      [50, 50],
      [50, 80],
      [10, 80],
    ],
    keepOutsMm: [
      [
        [21, 32],
        [24, 32],
        [24, 35],
        [21, 35],
      ],
    ],
    heightMm: 40,
  };
  const layout = arrangeBounds([box(80, 80, 24, 24)], cut);
  expect(layout).toEqual({ placed: [{ part: 0, at: [-56, -60] }], unplaced: [] });
  // The footprint spans the empty corner of the L for every possible translation.
  expect(arrangeBounds([box(80, 80, 50, 50)], cut)).toEqual({ placed: [], unplaced: [0] });
});

test("unplaced originals stay reserved and a part above the bed height is not translated", () => {
  const parts = [box(10, 20, 30, 30, 100), box(55, 41, 16, 12)];
  expect(arrangeBounds(parts, bed)).toEqual({
    placed: [{ part: 1, at: [-13, -21] }],
    unplaced: [0],
  });
});

test("a second pass can use space freed by a later part without overwriting an unplaced original", () => {
  const parts = [box(81, 20, 40, 30), box(32, 20, 10, 12)];
  const layout = arrangeBounds(parts, bed);
  expect(layout).toEqual({
    placed: [
      { part: 1, at: [-22, 0] },
      { part: 0, at: [-59, 0] },
    ],
    unplaced: [],
  });
});

test("a plate with too many parts does not start an unbounded search", () => {
  expect(
    arrangeBounds(
      Array.from({ length: 257 }, () => box(10, 20)),
      bed,
    ),
  ).toBeUndefined();
});
