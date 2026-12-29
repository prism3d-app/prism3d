import { expect, test } from "bun:test";
import type { Sight } from "@prism3d/shared/viewport";
import { fireEvent, within } from "@testing-library/dom";
import { render } from "lit";
import type { ArcCurve } from "../../../engine/engine";
import type { SketchShape } from "../../../sketch/sketch";
import { extrusionGuide, inside } from "../extrude-geometry";
import { sheetArea, sketchSheet } from "../sketch-sheet";

const notch: ArcCurve = {
  kind: "arc",
  item: "notch",
  centre: [5, 10],
  radius: 3,
  from: [8, 10],
  to: [2, 10],
  start: 0,
  sweep: -Math.PI,
};

const notchedProfile: SketchShape = {
  shape: "path",
  plane: "xy",
  x: 0,
  y: 0,
  curves: [
    { kind: "line", item: "bottom", from: [0, 0], to: [10, 0] },
    { kind: "line", item: "right", from: [10, 0], to: [10, 10] },
    { kind: "line", item: "top_right", from: [10, 10], to: notch.from },
    notch,
    { kind: "line", item: "top_left", from: notch.to, to: [0, 10] },
    { kind: "line", item: "left", from: [0, 10], to: [0, 0] },
  ],
};

test("the sketch sheet fits the extrema of the swept arc without including its centre", () => {
  const nearest = 20 + Math.sqrt(12.5);
  const [left, top, width, height] = sheetArea({
    shape: "path",
    plane: "xy",
    x: 20,
    y: 30,
    open: true,
    curves: [
      {
        kind: "arc",
        item: "short",
        centre: [20, 30],
        radius: 5,
        from: [nearest, 30 + Math.sqrt(12.5)],
        to: [nearest, 30 - Math.sqrt(12.5)],
        start: Math.PI / 4,
        sweep: -Math.PI / 2,
      },
    ],
  });
  expect(left + width / 2).toBeCloseTo((nearest + 25) / 2, 8);
  expect(top + height / 2).toBeCloseTo(-30, 8);
  expect(width).toBeCloseTo(Math.sqrt(50) * 1.35, 8);
});

test("the sheet draws placed and preview arcs with reflected SVG sweep flags", () => {
  const host = document.createElement("div");
  render(
    sketchSheet({
      shape: notchedProfile,
      area: sheetArea(notchedProfile),
      plane: "xy",
      previewLine: {
        kind: "arc",
        item: "preview",
        centre: [0, 4],
        radius: 5,
        from: [5, 4],
        to: [0, -1],
        start: 0,
        sweep: (3 * Math.PI) / 2,
      },
      corner: undefined,
      pending: false,
      sizeOnRelease: false,
      click: () => undefined,
      move: () => undefined,
    }),
    host,
  );
  const sheet = within(host).getByRole("img", { name: "XY sketch canvas" });
  // The path commands are the geometry the browser consumes, not a snapshot of the element.
  const placed = sheet.querySelector('[data-segment="notch"]')?.getAttribute("d")?.split(/\s+/);
  const preview = sheet.querySelector("[data-preview]")?.getAttribute("d")?.split(/\s+/);
  expect(placed).toEqual(["M", "8", "-10", "A", "3", "3", "0", "0", "1", "2", "-10"]);
  expect(preview).toEqual(["M", "5", "-4", "A", "5", "5", "0", "1", "0", "0", "1"]);
});

test("the profile pick follows the concave arc instead of accepting the notch", () => {
  expect(inside(notchedProfile, [5, 8], 20)).toBe(false);
  expect(inside(notchedProfile, [5, 6.9], 20)).toBe(true);
  expect(inside(notchedProfile, [1, 8], 20)).toBe(true);
});

test("for an arc-first path, the closing target is at the first endpoint, not the centre", () => {
  const host = document.createElement("div");
  let closed = false;
  render(
    sketchSheet({
      shape: { shape: "path", plane: "xy", x: 5, y: 10, curves: [notch], open: true },
      area: [-10, -20, 30, 30],
      plane: "xy",
      corner: undefined,
      pending: false,
      sizeOnRelease: false,
      close: () => {
        closed = true;
      },
      click: () => undefined,
      move: () => undefined,
    }),
    host,
  );
  const sheet = within(host).getByRole("img", { name: "XY sketch canvas" });
  const target = sheet.querySelector('circle[aria-hidden="true"]');
  if (!target) throw new Error("Missing path closing target");
  expect([Number(target.getAttribute("cx")), Number(target.getAttribute("cy"))]).toEqual([8, -10]);
  fireEvent.click(target);
  expect(closed).toBe(true);
});

test("a path explicitly kept open cannot be picked even when its endpoints meet", () => {
  expect(inside({ ...notchedProfile, open: true }, [1, 8], 20)).toBe(false);
});

function projectedNotchMin(points: string) {
  const notchPoints = points
    .split(" ")
    .map((point) => point.split(",").map(Number))
    .filter(([x = 0]) => x > 40 && x < 160);
  return Math.min(...notchPoints.map(([, y = 0]) => y));
}

test("the projected extrusion keeps both curved rims without adding seams at sample points", () => {
  const sight: Sight = {
    place: ([x, y, z]) => [20 * x, 20 * y + z, z],
    under: () => [0, 0, 0],
    toward: [0, 0, 1],
    scale: 20,
  };
  const guide = extrusionGuide(notchedProfile, 5, sight);
  expect(projectedNotchMin(guide.base)).toBeCloseTo(140, 0);
  expect(projectedNotchMin(guide.top)).toBeCloseTo(145, 0);
  expect(guide.sides).toHaveLength(6);
});
