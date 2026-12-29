import { expect, test } from "bun:test";
import { arcCurve, pointOnArc } from "../arc";

test("a clockwise arc crosses zero without losing its exact cardinal endpoints", () => {
  const arc = arcCurve("bend", [10, 20], 5, 450, -180);
  if (!arc) throw new Error("Expected a semicircle");
  expect(arc).toEqual({
    kind: "arc",
    item: "bend",
    centre: [10, 20],
    radius: 5,
    start: Math.PI / 2,
    sweep: -Math.PI,
    from: [10, 25],
    to: [10, 15],
  });
  expect([0, 0.5, 1].map((fraction) => pointOnArc(arc, fraction))).toEqual([
    [10, 25],
    [15, 20],
    [10, 15],
  ]);
});

test("noncardinal input angles can end exactly on a cardinal axis", () => {
  const arc = arcCurve("bend", [10, 20], 5, 22.1, 67.9);
  expect(arc?.to).toEqual([10, 25]);
});

test.each([[0], [360], [-360], [720], [Infinity], [Number.NaN], [1e-8]])("refuses a sweep of %s degrees", (sweep) => {
  expect(arcCurve("bend", [0, 0], 5, 0, sweep)).toBeUndefined();
});

test.each([[0], [-1], [Infinity], [Number.NaN]])("refuses a non-usable radius of %s", (radius) => {
  expect(arcCurve("bend", [0, 0], radius, 0, 90)).toBeUndefined();
});

test("refuses arc points that are nonfinite or collapse at their sketch coordinates", () => {
  expect(arcCurve("bend", [0, 0], 5, Infinity, 90)).toBeUndefined();
  expect(arcCurve("bend", [Infinity, 0], 5, 0, 90)).toBeUndefined();
  expect(arcCurve("bend", [1e20, 1e20], 5, 0, 90)).toBeUndefined();
});
