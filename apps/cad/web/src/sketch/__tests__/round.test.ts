import { expect, test } from "bun:test";
import { EMPTY_DESIGN } from "../../design/design";
import type { Flat } from "../../engine/engine";
import { type LineCurve, profileIssue } from "../../engine/profile";
import { type LineAt, lineShape } from "../line";
import { type PathAt, readPath } from "../path";
import { type CornerRound, roundableCorners, roundedCurves } from "../round";
import { readSketch } from "../sketch";

const line = (item: string, from: Flat, to: Flat): LineCurve => ({ kind: "line", item, from, to });
const round = (after: string, radius = 1): CornerRound<number> => ({ after, id: `${after}_round`, radius });
const east = line("east", [0, 0], [10, 0]);
const north = line("north", [10, 0], [10, 4]);
const west = line("west", [10, 4], [0, 4]);
const south = line("south", [0, 4], [0, 0]);
const box = [east, north, west, south];

test("roundable corners use the incoming ID, skip straight joints, and include the seam only when closed", () => {
  const split = [line("lead", [0, 0], [6, 0]), line("east", [6, 0], [10, 0]), north, west, south];
  const open: { after: string; point: Flat }[] = [
    { after: "east", point: [10, 0] },
    { after: "north", point: [10, 4] },
    { after: "west", point: [0, 4] },
  ];
  expect(roundableCorners(split, true)).toEqual(open);
  expect(roundableCorners(split, false)).toEqual([...open, { after: "south", point: [0, 0] }]);
  expect(roundableCorners([east, line("back", [10, 0], [0, 0])], false)).toEqual([]);
  expect(roundableCorners([east, west], true)).toEqual([]);
});

test("a clockwise oblique corner has the requested radius and the two exact tangency locations", () => {
  const result = roundedCurves([east, line("down", [10, 0], [0, -10])], true, [round("east", 2)]);
  const arc = result?.[1];
  if (arc?.kind !== "arc") throw new Error("Expected a tangent arc");
  const root = Math.SQRT2;
  expect(arc).toMatchObject({
    item: "east_round",
    radius: 2,
    start: Math.PI / 2,
    sweep: (-3 * Math.PI) / 4,
    from: [expect.closeTo(8 - 2 * root, 12), 0],
    to: [expect.closeTo(8 - root, 12), expect.closeTo(-2 - root, 12)],
    centre: [expect.closeTo(8 - 2 * root, 12), -2],
  });
  expect(result?.[0]).toEqual(line("east", [0, 0], arc.from));
  expect(result?.[2]).toEqual(line("down", arc.to, [0, -10]));
});

test("rounding a closed line chain's generated seam keeps the closing line ID and untouched sides", () => {
  const shape: LineAt<number> = {
    shape: "line",
    plane: "xy",
    x: 0,
    y: 0,
    segments: [
      { id: "east", length: 10, angle: 0 },
      { id: "north", length: 4, angle: 90 },
      { id: "west", length: 10, angle: 180 },
    ],
    close: "south",
    rounds: [round("south")],
  };
  expect(lineShape(shape)?.curves).toEqual([
    line("east", [1, 0], [10, 0]),
    north,
    west,
    line("south", [0, 4], [0, 1]),
    {
      kind: "arc",
      item: "south_round",
      from: [0, 1],
      to: [1, 0],
      centre: [1, 1],
      radius: 1,
      start: -Math.PI,
      sweep: Math.PI / 2,
    },
  ]);
});

test("an almost coincident closed seam rounds on the original two line supports", () => {
  const corner = [east, north, west, line("south", [0, 4], [0, 0.0000005])];
  const curves = roundedCurves(corner, false, [round("south")]);
  expect(curves?.at(-1)).toMatchObject({ kind: "arc", from: [0, 1], to: [1, 0], centre: [1, 1] });
});

test("rounding one corner again does not change an adjoining arc or untouched line", () => {
  const first = round("east");
  const second = round("north", 2);
  const both = roundedCurves(box, false, [first, second]);
  expect(roundedCurves(box, false, [second, first])).toEqual(both);
  const edited = roundedCurves(box, false, [{ ...first, radius: 1.5 }, second]);
  expect(edited?.map(({ item }) => item)).toEqual(["east", "east_round", "north", "north_round", "west", "south"]);
  expect(edited?.[3]).toEqual(both?.[3]);
  expect(edited?.[5]).toBe(south);
  expect(edited?.[2]).toEqual(line("north", [10, 1.5], [10, 2]));
});

const mixed: PathAt<string> = {
  shape: "path",
  plane: "xy",
  x: "1 mm",
  y: "2 mm",
  segments: [
    { kind: "line", id: "lower", length: "10 mm", angle: "0 deg" },
    { kind: "line", id: "right", length: "4 mm", angle: "90 deg" },
    { kind: "arc", id: "rim", radius: "2 mm", start: "0 deg", sweep: "90 deg" },
  ],
};

test("an open path stays open after rounding its line corner and its existing circular arc does not move", () => {
  const pristine = readPath(mixed, EMPTY_DESIGN);
  const rounded = readPath(
    { ...mixed, rounds: [{ after: "lower", id: "base_round", radius: "2 mm / 2" }] },
    EMPTY_DESIGN,
  );
  expect(roundableCorners(pristine?.curves ?? [], true)).toEqual([{ after: "lower", point: [11, 2] }]);
  expect(rounded?.open).toBe(true);
  expect(rounded?.curves[1]).toMatchObject({ item: "base_round", radius: 1, from: [10, 2], to: [11, 3] });
  expect(rounded?.curves[3]).toEqual(pristine?.curves[2]);
  expect(
    readPath({ ...mixed, rounds: [{ after: "right", id: "wrong", radius: "1 mm" }] }, EMPTY_DESIGN),
  ).toBeUndefined();
});

test.each([
  ["a missing corner", [round("missing")]],
  ["a zero radius", [round("east", 0)]],
  ["a negative radius", [round("east", -1)]],
  ["a nonfinite radius", [round("east", Infinity)]],
  ["a radius that consumes one line", [round("east", 4)]],
  ["two trims that meet on a line", [round("east", 2), round("north", 2)]],
  ["two trims that pass one another on a line", [round("east", 3), round("north", 2)]],
  ["two rounds at the same corner", [round("east"), { ...round("east"), id: "other" }]],
  ["a round reusing a line ID", [{ after: "east", id: "north", radius: 1 }]],
] as const)("the model refuses %s", (_why, rounds) => {
  expect(roundedCurves(box, false, rounds)).toBeUndefined();
});

test("distinct round arcs that intersect are refused even on an open chain", () => {
  const chain = [
    line("first", [-4, 0], [0, 0]),
    line("up", [0, 0], [0, 4]),
    line("across", [0, 4], [-4, 4]),
    line("down", [-4, 4], [-4, 2]),
    line("second", [-4, 2], [-1, 2]),
    line("tail", [-1, 2], [-1, -2]),
  ];
  expect(roundedCurves(chain, true, [round("first", 2), round("second", 2)])).toBeUndefined();
});

test("an open chain can keep an old crossing between two untouched lines", () => {
  const chain = [east, north, west, line("up", [0, 4], [0, 8]), line("crosses_west", [0, 8], [8, 2])];
  const curves = roundedCurves(chain, true, [round("east")]);
  expect(curves?.[1]).toMatchObject({ kind: "arc", item: "east_round", from: [9, 0], to: [10, 1] });
  expect(curves?.[3]).toBe(west);
  expect(curves?.[5]).toBe(chain[4]);
});

test("an open chain refuses a new round that crosses a distant original segment", () => {
  const chain = [east, north, west, south, line("near_round", [0, 0], [10, 2])];
  expect(roundedCurves(chain, true, [round("east", 1)])?.[1]?.item).toBe("east_round");
  expect(roundedCurves(chain, true, [round("east", 3)])).toBeUndefined();
});

test("a closed sketch refuses a radius that crosses an otherwise valid distant side", () => {
  const chain = [
    east,
    line("right", [10, 0], [10, 10]),
    line("top_right", [10, 10], [9, 10]),
    line("notch_right", [9, 10], [9, 0.5]),
    line("notch_base", [9, 0.5], [8, 0.5]),
    line("notch_left", [8, 0.5], [8, 10]),
    line("top_left", [8, 10], [0, 10]),
    line("left", [0, 10], [0, 0]),
  ];
  expect(profileIssue({ curves: chain })).toBeUndefined();
  expect(roundedCurves(chain, false, [round("east", 1)])?.[1]?.item).toBe("east_round");
  expect(roundedCurves(chain, false, [round("east", 4)])).toBeUndefined();
});

test("a rectangular sketch exposes curves only when rounded, preserving its dimensions and the stock side names", () => {
  const rectangle = { shape: "rectangle", plane: "xy", x: "0 mm", y: "0 mm", width: "10 mm", height: "4 mm" } as const;
  expect(readSketch(rectangle, EMPTY_DESIGN)).toEqual({
    shape: "rectangle",
    plane: "xy",
    x: 0,
    y: 0,
    width: 10,
    height: 4,
  });
  expect(
    readSketch({ ...rectangle, rounds: [{ after: "left", id: "seam", radius: "1 mm" }] }, EMPTY_DESIGN),
  ).toMatchObject({
    shape: "rectangle",
    width: 10,
    height: 4,
    curves: [
      { item: "front", from: [1, 0], to: [10, 0] },
      { item: "right" },
      { item: "back" },
      { item: "left", from: [0, 4], to: [0, 1] },
      { item: "seam", radius: 1, centre: [1, 1] },
    ],
  });
});
