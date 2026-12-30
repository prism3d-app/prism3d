import { expect, test } from "bun:test";
import { arcCurve } from "../../engine/arc";
import { bezierCurve } from "../../engine/bezier";
import type { Curve, Flat } from "../../engine/engine";
import { type ChainCurve, joinMirror, mirrorCurve, mirrorNames, mirrorPoint, onMirror } from "../mirror";

const line = (item: string, from: Flat, to: Flat) => ({ kind: "line", item, from, to }) as const;
const round = (value: number) => Math.round(value * 1e9) / 1e9 + 0;
const places = (...points: Flat[]) => points.flatMap((point) => point.map(round));
/** A curve as its name, its ends, and what else places it. */
function drawn(curve: Curve) {
  if (curve.kind === "circle") return [curve.item, ...places(curve.centre), curve.radius];
  const ends = [curve.item, ...places(curve.from, curve.to)];
  if (curve.kind === "line") return ends;
  if (curve.kind === "bezier") return [...ends, ...places(...curve.handles)];
  return [...ends, ...places(curve.centre), round((curve.sweep * 180) / Math.PI)];
}
const upright = { point: [10, 0], along: [0, 3] } as const;
const level = { point: [0, 0], along: [1, 0] } as const;
const slanted = { point: [0, 0], along: [2, 2] } as const;
const quarter = arcCurve("quarter", [0, 0], 5, 0, 90);
const curve = bezierCurve("curve", [0, 0], [3, 5], [7, 5], [9, 1]);
if (!quarter || !curve) throw new Error("Expected an arc and a Bézier curve");

test("a place is as far behind the mirror as it was in front, and a place on the mirror stays where it is", () => {
  expect(places(mirrorPoint(upright, [4, 7]))).toEqual([16, 7]);
  expect(places(mirrorPoint(level, [4, 7]))).toEqual([4, -7]);
  expect(places(mirrorPoint(slanted, [4, 7]))).toEqual([7, 4]);
  expect(places(mirrorPoint(upright, [10, -3]))).toEqual([10, -3]);
  expect(onMirror(upright, [10, 400])).toBe(true);
  expect(onMirror(upright, [10.001, 0])).toBe(false);
});

test("every kind of curve has an image of the same kind, and an arc's turns the other way", () => {
  expect(drawn(mirrorCurve(upright, line("floor", [0, 0], [4, 0])))).toEqual(["floor", 20, 0, 16, 0]);
  expect(drawn(mirrorCurve(upright, { kind: "circle", item: "rim", centre: [2, 3], radius: 5 }, "ring"))).toEqual([
    "ring",
    18,
    3,
    5,
  ]);
  // From the right of its circle up to the top, the quarter turn becomes one from the left up to the top.
  expect(drawn(mirrorCurve(upright, quarter, "image"))).toEqual(["image", 15, 0, 20, 5, 20, 0, -90]);
  expect(drawn(mirrorCurve(level, quarter))).toEqual(["quarter", 5, 0, 0, -5, 0, 0, -90]);
  expect(drawn(mirrorCurve(slanted, quarter))).toEqual(["quarter", 0, 5, 5, 0, 0, 0, -90]);
  expect(drawn(mirrorCurve(level, curve))).toEqual(["curve", 0, 0, 9, -1, 3, -5, 7, -5]);
});

test("the image of each item has a name that is the same every time", () => {
  expect(mirrorNames(["line_1", "arc_2"])).toEqual(["mirror_line_1", "mirror_arc_2"]);
  // A name that is taken, too long or not a usable name gets the next free number.
  expect(mirrorNames(["a", "mirror_a", "frontSide", "x".repeat(30)])).toEqual([
    "mirror_1",
    "mirror_mirror_a",
    "mirror_2",
    "mirror_3",
  ]);
  expect(mirrorNames(["a"], ["a", "mirror_a", "mirror_1"])).toEqual(["mirror_2"]);
});

const joined = (curves: readonly ChainCurve[], mirror: Parameters<typeof joinMirror>[1]) => {
  const made = joinMirror(curves, mirror, mirrorNames(curves.map(({ item }) => item)));
  return made.ok ? { ...made, curves: made.curves.map(drawn), added: made.added.map(drawn) } : made.issue;
};

test("an open chain with an end on the mirror is carried on by its image", () => {
  const half = [line("a", [0, 0], [0, 4]), line("b", [0, 4], [10, 8])];
  // Only the end is on the mirror: the image is drawn after it, backwards.
  expect(joined(half, upright)).toEqual({
    ok: true,
    closed: false,
    before: false,
    added: [
      ["mirror_b", 10, 8, 20, 4],
      ["mirror_a", 20, 4, 20, 0],
    ],
    curves: [
      ["a", 0, 0, 0, 4],
      ["b", 0, 4, 10, 8],
      ["mirror_b", 10, 8, 20, 4],
      ["mirror_a", 20, 4, 20, 0],
    ],
  });
  // Only the start is on the mirror: the image comes first, and ends where the chain starts.
  expect(joined(half, level)).toMatchObject({
    closed: false,
    before: true,
    curves: [
      ["mirror_b", 10, -8, 0, -4],
      ["mirror_a", 0, -4, 0, 0],
      ["a", 0, 0, 0, 4],
      ["b", 0, 4, 10, 8],
    ],
  });
  // Both ends are on the mirror: the chain and its image close.
  const cap = [line("a", [10, 0], [4, 0]), line("b", [4, 0], [4, 6]), line("c", [4, 6], [10, 6])];
  expect(joined(cap, upright)).toMatchObject({
    closed: true,
    before: false,
    added: [
      ["mirror_c", 10, 6, 16, 6],
      ["mirror_b", 16, 6, 16, 0],
      ["mirror_a", 16, 0, 10, 0],
    ],
  });
  // An arc and a Bézier curve are drawn backwards too.
  const rise = bezierCurve("curve", [0, 5], [3, 8], [7, 9], [10, 9]);
  expect(joined(rise ? [quarter, rise] : [], upright)).toMatchObject({
    added: [
      ["mirror_curve", 10, 9, 20, 5, 13, 9, 17, 8],
      ["mirror_quarter", 20, 5, 15, 0, 20, 0, 90],
    ],
  });
});

test("a chain that does not reach the mirror, or that would meet its image somewhere else, is not joined", () => {
  expect(joined([line("a", [0, 0], [4, 0])], upright)).toBe("apart");
  expect(joined([], upright)).toBe("apart");
  // The chain crosses the mirror on its way to it.
  expect(joined([line("a", [0, 0], [14, 4]), line("b", [14, 4], [10, 8])], upright)).toBe("crossing");
  // A line along the mirror is its own image.
  expect(joined([line("a", [10, 0], [10, 5])], upright)).toBe("crossing");
});
