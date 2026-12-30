import { expect, test } from "bun:test";
import { arcCurve } from "../../engine/arc";
import { bezierCurve } from "../../engine/bezier";
import type { Curve, Flat } from "../../engine/engine";
import { insideIsLeft, offsetChain } from "../offset";

const line = (item: string, from: Flat, to: Flat) => ({ kind: "line", item, from, to }) as const;
const arc = (...given: Parameters<typeof arcCurve>) => {
  const made = arcCurve(...given);
  if (!made) throw new Error("Expected an arc");
  return made;
};
const round = (value: number) => Math.round(value * 1e9) / 1e9 + 0;
/** Each segment as its name, its two ends and, for an arc, its radius. */
const drawn = (curves: readonly Curve[], open: boolean, distance: number) => {
  const offset = offsetChain(curves, open, distance);
  if (!offset.ok) return offset.issue;
  return offset.curves.map((curve) => [
    curve.item,
    ...[...curve.from, ...curve.to].map(round),
    ...(curve.kind === "arc" ? [round(curve.radius)] : []),
  ]);
};
const loop = (...corners: Flat[]) =>
  corners.map((from, at) => line(`side_${at + 1}`, from, corners[(at + 1) % corners.length] ?? from));
const chain = (...corners: Flat[]) => loop(...corners).slice(0, -1);

const square = loop([0, 0], [10, 0], [10, 10], [0, 10]);

test("a closed outline moves in or out with its sides parallel and its corners sharp", () => {
  expect(insideIsLeft(square)).toBe(true);
  expect(insideIsLeft(loop([0, 0], [0, 10], [10, 10], [10, 0]))).toBe(false);
  expect(drawn(square, false, 2)).toEqual([
    ["side_1", 2, 2, 8, 2],
    ["side_2", 8, 2, 8, 8],
    ["side_3", 8, 8, 2, 8],
    ["side_4", 2, 8, 2, 2],
  ]);
  expect(drawn(square, false, -2)).toEqual([
    ["side_1", -2, -2, 12, -2],
    ["side_2", 12, -2, 12, 12],
    ["side_3", 12, 12, -2, 12],
    ["side_4", -2, 12, -2, -2],
  ]);
});

test("an open chain moves to the left or right of the way it is drawn, and its ends only move sideways", () => {
  const corner = chain([0, 0], [10, 0], [10, 10]);
  expect(drawn(corner, true, 2)).toEqual([
    ["side_1", 0, 2, 8, 2],
    ["side_2", 8, 2, 8, 10],
  ]);
  expect(drawn(corner, true, -2)).toEqual([
    ["side_1", 0, -2, 12, -2],
    ["side_2", 12, -2, 12, 10],
  ]);
  // A line that carries straight on needs no new corner.
  expect(drawn(chain([0, 0], [4, 0], [10, 0]), true, 1)).toEqual([
    ["side_1", 0, 1, 4, 1],
    ["side_2", 4, 1, 10, 1],
  ]);
});

test("an arc keeps its centre and takes a new radius", () => {
  const quarter = arc("quarter", [0, 0], 5, 0, 90);
  expect(drawn([quarter], true, 2)).toEqual([["quarter", 3, 0, 0, 3, 3]]);
  expect(drawn([quarter], true, -2)).toEqual([["quarter", 7, 0, 0, 7, 7]]);
  // Going clockwise, the centre is on the right.
  expect(drawn([arc("back", [0, 0], 5, 90, -90)], true, 2)).toEqual([["back", 0, 7, 7, 0, 7]]);
  // A slot: its sides stay tangent to its caps.
  const slot = [
    line("side_a", [0, -2], [10, -2]),
    arc("cap_end", [10, 0], 2, -90, 180),
    line("side_b", [10, 2], [0, 2]),
    arc("cap_start", [0, 0], 2, 90, 180),
  ];
  expect(insideIsLeft(slot)).toBe(true);
  expect(drawn(slot, false, -1)).toEqual([
    ["side_a", 0, -3, 10, -3],
    ["cap_end", 10, -3, 10, 3, 3],
    ["side_b", 10, 3, 0, 3],
    ["cap_start", 0, 3, 0, -3, 3],
  ]);
  // A line that meets an arc at a corner is cut back to where the two cross.
  const hook = [line("stem", [0, 0], [10, 0]), arc("bend", [15, 0], 5, 180, -90)];
  expect(drawn(hook, true, 2)).toEqual([
    ["stem", 0, 2, 8.291796068, 2],
    ["bend", 8.291796068, 2, 15, 7, 7],
  ]);
});

test("an outline that cannot be offset says why", () => {
  // A side that would have no length left, or would run backwards.
  expect(drawn(square, false, 5)).toBe("collapse");
  expect(drawn(square, false, 6)).toBe("collapse");
  // An arc with no radius left.
  expect(drawn([arc("quarter", [0, 0], 5, 0, 90)], true, 5)).toBe("collapse");
  // An arc pushed round until it has no sweep left.
  const nub = [line("stem", [0, 0], [10, 0]), arc("bend", [15, 0], 5, 180, -20)];
  expect(drawn(nub, true, 2)).toHaveLength(2);
  expect(drawn(nub, true, 3)).toBe("collapse");
  // A line and an arc that no longer reach each other.
  expect(drawn([line("stem", [0, 0], [10, 0]), arc("bend", [15, 0], 5, 180, 90)], true, 3)).toBe("gap");
  // A chain that doubles back on itself has no corner to keep.
  expect(drawn(chain([0, 0], [10, 0], [0, 0]), true, 1)).toBe("gap");
  // Parts that were clear of each other and now cross.
  const coil = chain([0, 0], [10, 0], [10, 10], [0, 10], [0, 1]);
  expect(drawn(coil, true, -1)).toHaveLength(4);
  expect(drawn(coil, true, 2)).toBe("crossing");
  const curve = bezierCurve("curve", [0, 0], [3, 5], [7, 5], [10, 0]);
  expect(drawn(curve ? [curve] : [], true, 1)).toBe("curve");
  expect(drawn([], true, 1)).toBe("curve");
  expect(drawn([{ kind: "circle", item: "rim", centre: [0, 0], radius: 5 }], false, 1)).toBe("curve");
  expect(insideIsLeft([{ kind: "circle", item: "rim", centre: [0, 0], radius: 5 }])).toBe(true);
});
