import { expect, test } from "bun:test";
import type { DrawLines } from "../format";
import { layerEnd, prefixThrough } from "../move-order";

const outer: DrawLines = {
  purpose: "outer",
  points: new Float32Array(18),
  ends: new Uint32Array([2, 3, 3]),
  ordinals: new Uint32Array([1, 3, 5]),
};
const top: DrawLines = {
  purpose: "top",
  points: new Float32Array(18),
  ends: new Uint32Array([1, 2, 3]),
  ordinals: new Uint32Array([2, 4, 6]),
};
const lines = [outer, top];

test("layer bounds sum deposited moves across all purposes", () => {
  expect([-1, 0, 1, 2].map((layer) => layerEnd(lines, layer))).toEqual([0, 3, 5, 6]);
});

test.each([
  [0, 1, [1, 0]],
  [0, 2, [1, 1]],
  [0, 3, [2, 1]],
  [1, 4, [2, 2]],
  [1, 5, [3, 2]],
  [2, 6, [3, 3]],
] as const)("a scrub on layer %s to move %s retains earlier moves in both batches", (layer, move, expected) => {
  expect(lines.map((line) => prefixThrough(line, layer, move))).toEqual([...expected]);
});
