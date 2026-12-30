import { expect, test } from "bun:test";
import { render, svg } from "lit";
import type { Curve } from "../../../engine/engine";
import { projectionLines } from "../projection-lines";
import { areaWith, distanceTo } from "../projection-pick";

const line: Curve = { kind: "line", item: "l", from: [0, 0], to: [10, 0] };
const circle: Curve = { kind: "circle", item: "c", centre: [20, 0], radius: 5 };
// A quarter turn anticlockwise, from the right of the circle to its top.
const arc: Curve = {
  kind: "arc",
  item: "a",
  from: [5, 0],
  to: [0, 5],
  centre: [0, 0],
  radius: 5,
  start: 0,
  sweep: Math.PI / 2,
};
const bezier: Curve = {
  kind: "bezier",
  item: "b",
  from: [0, 0],
  to: [10, 0],
  handles: [
    [3, 5],
    [7, 5],
  ],
};

test("a pick is measured to the drawn part of each kind of curve", () => {
  expect(distanceTo(line, [5, 3])).toBe(3);
  // Past its end, a line is as far away as that end.
  expect(distanceTo(line, [14, 3])).toBe(5);
  expect(distanceTo({ ...line, to: [0, 0] }, [3, 4])).toBe(5);
  expect(distanceTo(circle, [20, 7])).toBe(2);
  expect(distanceTo(circle, [20, 0])).toBe(5);
  expect(distanceTo(arc, [6, 8])).toBe(5);
  // The rest of the arc's circle is not there to be picked.
  expect(distanceTo(arc, [0, -5])).toBeCloseTo(Math.hypot(5, 5), 12);
  expect(distanceTo({ ...arc, from: [0, 5], to: [5, 0], start: Math.PI / 2, sweep: -Math.PI / 2 }, [3, 4])).toBe(0);
  expect(distanceTo(bezier, [10, 2])).toBe(2);
});

test("the sheet stays where it is when the curves fit, and grows to a square around them when they do not", () => {
  const area = [-60, -50, 120, 100] as const;
  expect(areaWith(area, [])).toEqual(area);
  expect(areaWith(area, [line, circle, arc, bezier])).toEqual(area);
  // Sheet Y runs down, so a circle 100 mm up the sketch is above the area.
  const grown = areaWith(area, [{ ...circle, centre: [100, 100], radius: 10 }]);
  // 170 mm across and 160 mm up, with a tenth to spare, around the middle of both.
  expect(grown.map((part) => Math.round(part * 1e9) / 1e9)).toEqual([-68.5, -123.5, 187, 187]);
});

test("each projected curve is drawn as its own shape, with its state and the edge it came from", () => {
  const sheet = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  const curves = [
    { curve: line, state: "linked" },
    { curve: circle, state: "offered" },
    { curve: arc, state: "chosen" },
    { curve: { ...arc, sweep: -1.5 * Math.PI }, state: "offered" },
  ] as const;
  render(svg`${projectionLines(curves)}${projectionLines(undefined)}`, sheet);
  const drawn = [...sheet.querySelectorAll("g.cad-editor-sketch-projection")].map((group) => {
    const shape = group.firstElementChild;
    const read = (name: string) => shape?.getAttribute(name);
    return [group.getAttribute("data-projection"), group.getAttribute("data-edge"), shape?.localName, read("d")];
  });
  expect(drawn).toEqual([
    ["linked", "l", "line", null],
    ["offered", "c", "circle", null],
    // Up the sketch is up the sheet, where Y is negative; anticlockwise there is sweep flag 0.
    ["chosen", "a", "path", "M 5 0 A 5 5 0 0 0 0 -5"],
    ["offered", "a", "path", "M 5 0 A 5 5 0 1 1 0 -5"],
  ]);
  const ring = sheet.querySelector("circle");
  expect(["cx", "cy", "r"].map((name) => ring?.getAttribute(name))).toEqual(["20", "0", "5"]);
});
