import { expect, test } from "bun:test";
import type { Sight } from "@prism3d/shared/viewport";
import { render } from "lit";
import type { BezierCurve } from "../../../engine/engine";
import type { SketchShape } from "../../../sketch/sketch";
import { extrusionGuide, inside } from "../extrude-geometry";
import { sheetArea, sketchSheet } from "../sketch-sheet";

const arch: BezierCurve = {
  kind: "bezier",
  item: "arch",
  from: [0, 0],
  to: [10, 0],
  handles: [
    [0, 10],
    [10, 10],
  ],
};
const leaf: SketchShape = {
  shape: "path",
  plane: "xy",
  x: 0,
  y: 0,
  curves: [arch, { kind: "line", item: "chord", from: [10, 0], to: [0, 0] }],
};

function drawn(handles?: BezierCurve) {
  const host = document.createElement("div");
  const sheet = sketchSheet({
    shape: leaf,
    area: sheetArea(leaf),
    plane: "xy",
    corner: undefined,
    pending: false,
    sizeOnRelease: false,
    handles,
    click: () => undefined,
    move: () => undefined,
  });
  render(sheet, host);
  return host;
}

test("the sheet fits the handles and draws the curve itself, not a run of lines", () => {
  const [left, top, width, height] = sheetArea(leaf);
  expect([left + width / 2, top + height / 2, width]).toEqual([5, -5, 13.5]);
  const host = drawn();
  expect(host.querySelector('path[data-segment="arch"]')?.getAttribute("d")).toBe("M 0 0 C 0 -10 10 -10 10 0");
  expect(host.querySelectorAll("[data-handle]")).toHaveLength(0);
  const handles = [...drawn(arch).querySelectorAll("[data-handle]")].map((line) => line.getAttribute("d"));
  expect(handles).toEqual(["M 0 0 L 0 -10", "M 10 0 L 10 -10"]);
});

test("a point is inside only under the curve, and the preview follows it at the zoom in use", () => {
  expect(inside(leaf, [5, 7.4], 20)).toBe(true);
  expect(inside(leaf, [5, 7.6], 20)).toBe(false);
  expect(inside(leaf, [0.5, 6], 20)).toBe(false);
  expect(inside(leaf, [1.5, 1], 20)).toBe(true);
  expect(inside({ ...leaf, open: true }, [5, 5], 20)).toBe(false);
  const sight = (scale: number): Sight => ({
    scale,
    place: ([x, y, z]) => [x * scale, -y * scale, z],
    under: () => [0, 0, 0],
    toward: [0, 0, 1],
  });
  const coarse = extrusionGuide(leaf, 4, sight(1)).base.split(" ");
  const fine = extrusionGuide(leaf, 4, sight(40)).base.split(" ");
  expect(coarse.length).toBeLessThan(fine.length);
  expect(fine.length).toBeLessThanOrEqual(258);
  expect(fine[0]).toBe("0,0");
  expect(extrusionGuide(leaf, 4, sight(40)).sides).toHaveLength(2);
});
