import { expect, test } from "bun:test";
import type { Bounds, Sight, Vector } from "@prism3d/shared/viewport";
import { HOME, sightOf, standardView } from "../../../../../../../shared/web/src/viewport/camera";
import { dragStartValue, dragValue, outline, placementHandles } from "../placement-handles";

const bounds: Bounds = [
  [-10, -6, -2],
  [10, 6, 2],
];
const top = sightOf({ ...standardView(HOME, "top"), scale: 4 }, [100, 100]);
const pixel = ([x, y]: Vector) => [x, y] as const;

test("move projects onto the hit plate axis and ignores perpendicular drag", () => {
  expect(dragValue(top, bounds, "move", "x", 7, [50, 50], [90, 70])).toBeCloseTo(17);
  expect(dragValue(top, bounds, "move", "y", 9, [50, 50], [90, 70])).toBeCloseTo(4);
  expect(dragValue(top, bounds, "move", "z", 3, [50, 50], [90, 70])).toBe(3);
  const handles = placementHandles(top, bounds, "move");
  expect(handles.filter(({ d }) => d).map(({ axis }) => axis)).toEqual(["x", "y"]);
  expect(handles.find(({ axis }) => axis === "z")?.d).toBe("");
});

test("rotate uses the projected plane of the visible ring and the shared center", () => {
  const start = dragStartValue("rotate", "z", [0, 0, 300]);
  expect(dragValue(top, bounds, "rotate", "z", start, [70, 50], [50, 30])).toBeCloseTo(90);
  expect(dragValue(top, bounds, "rotate", "z", 3, [70, 50], [50, 70])).toBeCloseTo(-87);
  expect(dragValue(top, bounds, "rotate", "x", 3, [70, 50], [50, 30])).toBe(3);
  const visible = placementHandles(top, bounds, "rotate").filter(({ d }) => d);
  expect(visible.map(({ axis }) => axis)).toEqual(["z"]);
});

test("scale uses the deployed handle length, never crosses zero and outlines the visible selection", () => {
  expect(dragValue(top, bounds, "scale", "x", 100, [90, 50], [130, 50])).toBeCloseTo(200);
  expect(dragValue(top, bounds, "scale", "x", 100, [90, 50], [10, 50])).toBe(0.01);
  expect(placementHandles(top, bounds, "scale").filter(({ d }) => d)).toHaveLength(2);
  const box = outline(top, bounds);
  expect(box.x).toBeCloseTo(10);
  expect(box.y).toBeCloseTo(26);
  expect(box.width).toBeCloseTo(80);
  expect(box.height).toBeCloseTo(48);
});

test("the drag uses the active camera instead of assuming screen X is plate X", () => {
  const right = sightOf({ ...standardView(HOME, "right"), scale: 4 }, [100, 100]);
  const a = pixel(right.place([0, 0, 0]));
  const b = pixel(right.place([0, 8, 0]));
  expect(dragValue(right, bounds, "move", "y", 0, a, b)).toBeCloseTo(8);
  expect(dragValue(right, bounds, "move", "x", 0, a, b)).toBe(0);
  const stopped: Sight = { ...right, under: () => [0, 0, 0], toward: [0, 0, 1] };
  expect(dragValue(stopped, bounds, "rotate", "y", 5, a, b)).toBe(5);
});
