import { expect, test } from "bun:test";
import { arcCurve } from "../../engine/arc";
import { bezierCurve } from "../../engine/bezier";
import type { Curve, Flat } from "../../engine/engine";
import { crossings, supportOf } from "../crossings";
import { chainStops } from "../trim";

const line = (item: string, from: Flat, to: Flat) => ({ kind: "line", item, from, to }) as const;
const guide = (label: string, from: Flat, to: Flat) => ({ label, curve: line(label, from, to) });
const near = (points: readonly Flat[]) =>
  points.map(([x, y]) => [Math.round(x * 1e9) / 1e9 + 0, Math.round(y * 1e9) / 1e9 + 0]);
const meet = (a: Curve, b: Curve) => {
  const support = supportOf(a);
  return support ? near(crossings(support, b)) : "no support";
};

const floor = line("floor", [0, 0], [10, 0]);
const ring: Curve = { kind: "circle", item: "ring", centre: [0, 0], radius: 5 };
const quarter = arcCurve("quarter", [0, 0], 5, 0, 90);
if (!quarter) throw new Error("Expected a quarter turn");
const curve = bezierCurve("curve", [0, 0], [3, 5], [7, 5], [10, 0]);
if (!curve) throw new Error("Expected a Bézier curve");

test("a line carried on past its ends meets only the drawn part of another line, a circle or an arc", () => {
  expect(meet(floor, line("wall", [20, -5], [20, 5]))).toEqual([[20, 0]]);
  expect(meet(floor, line("short", [20, 1], [20, 5]))).toEqual([]);
  // Lines that run the same way have no single meeting place, even when one lies on the other.
  expect(meet(floor, line("level", [0, 3], [10, 3]))).toEqual([]);
  expect(meet(floor, line("same", [2, 0], [30, 0]))).toEqual([]);
  expect(meet(floor, ring)).toEqual([
    [-5, 0],
    [5, 0],
  ]);
  expect(meet(line("touching", [-9, 5], [9, 5]), ring)).toEqual([[0, 5]]);
  expect(meet(line("clear", [-9, 6], [9, 6]), ring)).toEqual([]);
  // The quarter arc is only the part from the right of the circle to its top, ends included.
  expect(meet(floor, quarter)).toEqual([[5, 0]]);
  expect(meet(line("upright", [0, -9], [0, 9]), quarter)).toEqual([[0, 5]]);
  expect(meet(line("low", [-9, -3], [9, -3]), quarter)).toEqual([]);
});

test("a circle meets lines and other circles, and a Bézier curve is neither carried on nor met", () => {
  expect(meet(ring, line("chord", [-9, 3], [9, 3]))).toEqual([
    [-4, 3],
    [4, 3],
  ]);
  expect(meet(ring, { ...ring, centre: [6, 0] })).toEqual([
    [3, -4],
    [3, 4],
  ]);
  expect(meet(ring, { ...ring, centre: [10, 0] })).toEqual([[5, 0]]);
  expect(meet(ring, { ...ring, centre: [11, 0] })).toEqual([]);
  expect(meet(ring, { ...ring, radius: 2 })).toEqual([]);
  expect(meet(ring, { ...ring, centre: [1, 0], radius: 2 })).toEqual([]);
  expect(meet(curve, floor)).toBe("no support");
  expect(meet(floor, curve)).toEqual([]);
});

const wall = line("wall", [10, 0], [10, 10]);
const corner = [floor, wall];
const brief = (stops: ReturnType<typeof chainStops>) =>
  stops.map(({ end, action, boundary, item, at, travel }) => [
    end,
    action,
    boundary,
    item,
    ...(near([at])[0] ?? []),
    Math.round(travel * 1e6) / 1e6,
  ]);

test("each end of an open chain can be cut back to what it crosses or carried on to what is ahead", () => {
  const stops = chainStops(corner, [
    guide("shelf", [0, 4], [20, 4]),
    guide("ceiling", [0, 15], [20, 15]),
    guide("post", [3, -5], [3, 5]),
    guide("fence", [-4, -5], [-4, 5]),
    // Behind the end that stays, so it is not a place for the other end to stop.
    guide("cellar", [0, -6], [20, -6]),
  ]);
  expect(brief(stops)).toEqual([
    ["end", "trim", "shelf", "wall", 10, 4, 4],
    ["end", "extend", "ceiling", "wall", 10, 15, 15],
    ["start", "trim", "post", "floor", 3, 0, 7],
    ["start", "extend", "fence", "floor", -4, 0, 14],
  ]);
  // The part that would go, and the part that would be added, each from the end as it is.
  expect(stops.map(({ piece }) => [piece.from, piece.to])).toEqual([
    [
      [10, 10],
      [10, 4],
    ],
    [
      [10, 10],
      [10, 15],
    ],
    [
      [0, 0],
      [3, 0],
    ],
    [
      [0, 0],
      [-4, 0],
    ],
  ]);
});

test("an end stops at the chain's own segments, and never where it already is or at a place twice", () => {
  const back = [...corner, line("top", [10, 10], [5, 10]), line("tail", [5, 10], [5, -5])];
  expect(brief(chainStops(back, [guide("again", [0, 0], [10, 0])]))).toEqual([
    ["end", "trim", "segment 1", "tail", 5, 0, 10],
    ["start", "trim", "segment 4", "floor", 5, 0, 5],
  ]);
  // The free end of the wall is already on this guide, and the other end already meets the wall.
  expect(chainStops(corner, [guide("lid", [0, 10], [20, 10])])).toEqual([]);
  expect(chainStops([], [guide("lid", [0, 10], [20, 10])])).toEqual([]);
});

test("an arc is cut back or carried on round its own circle, either way round and from either end", () => {
  const chord = guide("chord", [-9, 3], [9, 3]);
  const [trim, extend] = chainStops([quarter], [chord]).filter(({ end }) => end === "end");
  expect(brief([trim, extend].flatMap((stop) => stop ?? []))).toEqual([
    ["end", "trim", "chord", "quarter", 4, 3, Math.round(Math.atan2(3, 4) * 1e6) / 1e6],
    ["end", "extend", "chord", "quarter", -4, 3, Math.round(Math.atan2(3, -4) * 1e6) / 1e6],
  ]);
  expect(trim?.piece).toMatchObject({ kind: "arc", from: quarter.to, to: [4, 3], centre: [0, 0], radius: 5 });
  expect(trim?.piece).toHaveProperty("sweep", expect.closeTo(Math.atan2(3, 4) - Math.PI / 2, 9));
  expect(extend?.piece).toHaveProperty("sweep", expect.closeTo(Math.atan2(3, -4) - Math.PI / 2, 9));

  // From its start, the same arc is cut back to the nearer place and carried on, the other way, to the farther one.
  const starts = chainStops([quarter], [chord]).filter(({ end }) => end === "start");
  expect(brief(starts)).toEqual([
    ["start", "trim", "chord", "quarter", 4, 3, Math.round((Math.PI / 2 - Math.atan2(3, 4)) * 1e6) / 1e6],
    ["start", "extend", "chord", "quarter", -4, 3, Math.round((2.5 * Math.PI - Math.atan2(3, -4)) * 1e6) / 1e6],
  ]);
  const clockwise = arcCurve("clockwise", [0, 0], 5, 90, -90);
  if (!clockwise) throw new Error("Expected a clockwise quarter turn");
  expect(brief(chainStops([clockwise], [chord]).filter(({ end }) => end === "end"))).toEqual([
    ["end", "trim", "chord", "clockwise", 4, 3, Math.round((Math.PI / 2 - Math.atan2(3, 4)) * 1e6) / 1e6],
    ["end", "extend", "chord", "clockwise", -4, 3, Math.round((2.5 * Math.PI - Math.atan2(3, -4)) * 1e6) / 1e6],
  ]);
});

test("a Bézier end has no stops and is not a boundary, and a circle can stop a line twice", () => {
  expect(chainStops([curve], [guide("shelf", [0, 2], [20, 2])])).toEqual([]);
  expect(brief(chainStops([floor, curve], []))).toEqual([]);
  const disc = { label: "disc", curve: { ...ring, centre: [20, 0] as const } };
  expect(brief(chainStops([floor], [disc]).filter(({ end }) => end === "end"))).toEqual([
    ["end", "extend", "disc", "floor", 15, 0, 15],
    ["end", "extend", "disc", "floor", 25, 0, 25],
  ]);
});
