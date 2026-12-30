import { expect, test } from "bun:test";
import { arcCurve } from "../../engine/arc";
import { bezierCurve } from "../../engine/bezier";
import type { Profile } from "../../engine/engine";
import { SketchLines, sketchLines } from "../sketch-lines";

test("an open outline follows the plane axes and offset with no closing segment", () => {
  const profile: Profile = {
    plane: "xz",
    offset: 3,
    open: true,
    curves: [
      { kind: "line", item: "first", from: [2, 4], to: [7, 4] },
      { kind: "line", item: "second", from: [7, 4], to: [7, 6] },
    ],
  };
  expect(sketchLines(profile)).toEqual(new Float32Array([2, -3, 4, 7, -3, 4, 7, -3, 4, 7, -3, 6]));
});

test("the signed arc and its exact endpoints lie on an oblique face", () => {
  const arc = arcCurve("arc", [0, 0], 5, 0, -180);
  if (!arc) throw new Error("Expected a semicircle");
  const q = Math.SQRT1_2;
  const lines = sketchLines({
    plane: "xy",
    offset: 0,
    open: true,
    frame: { origin: [3, 0, 3], right: [q, 0, -q], up: [0, 1, 0], normal: [q, 0, q] },
    curves: [arc],
  });
  if (!lines) throw new Error("Expected drawn segments");
  expect(lines.slice(0, 3)).toEqual(new Float32Array([3 + 5 * q, 0, 3 - 5 * q]));
  expect(lines.slice(-3)).toEqual(new Float32Array([3 - 5 * q, 0, 3 + 5 * q]));
  expect(lines.slice(24 * 6, 24 * 6 + 3)).toEqual(new Float32Array([3, -5, 3]));
  for (let at = 0; at < lines.length; at += 3) expect(Number(lines[at]) + Number(lines[at + 2])).toBeCloseTo(6, 5);
});

test("sampling closes a full circle, reuses unchanged lines and omits undrawable sketches", () => {
  const circle: Profile = {
    plane: "yz",
    offset: 0,
    curves: [{ kind: "circle", item: "rim", centre: [0, 0], radius: 2 }],
  };
  const empty = { ...circle, curves: [] };
  const huge: Profile = { ...circle, curves: [{ kind: "circle", item: "rim", centre: [1e40, 0], radius: 2 }] };
  const drawing = new SketchLines();
  const first = drawing.draw(
    new Map([
      ["circle", circle],
      ["empty", empty],
      ["huge", huge],
    ]),
  );
  const lines = first.get("circle");
  expect([...first.keys()]).toEqual(["circle"]);
  expect(lines?.slice(0, 3)).toEqual(new Float32Array([0, 2, 0]));
  expect(lines?.slice(-3)).toEqual(lines?.slice(0, 3));
  expect(drawing.draw(new Map([["circle", circle]])).get("circle")).toBe(lines);
});

test("an excess outline does not grow the drawing past its line budget", () => {
  const circle = { kind: "circle", item: "rim", centre: [0, 0], radius: 2 } as const;
  const dense: Profile = { plane: "xy", offset: 0, curves: Array.from({ length: 128 }, () => circle) };
  const sketches = new Map(Array.from({ length: 30 }, (_, at) => [`dense-${at}`, dense]));
  expect(new SketchLines().draw(sketches).size).toBe(20);
});

test("a curve is drawn through its own points from one exact end to the other", () => {
  const curve = bezierCurve("curve", [0, 0], [0, 10], [10, 10], [10, 0]);
  if (!curve) throw new Error("Expected a usable curve");
  const lines = sketchLines({ plane: "xy", offset: 2, open: true, curves: [curve] });
  if (!lines) throw new Error("Expected drawn segments");
  expect(lines).toHaveLength(48 * 6);
  expect(lines.slice(0, 3)).toEqual(new Float32Array([0, 0, 2]));
  expect(lines.slice(-3)).toEqual(new Float32Array([10, 0, 2]));
  expect(lines.slice(24 * 6, 24 * 6 + 3)).toEqual(new Float32Array([5, 7.5, 2]));
});
