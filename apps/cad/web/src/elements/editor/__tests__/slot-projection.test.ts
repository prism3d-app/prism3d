import { expect, test } from "bun:test";
import type { Sight } from "@prism3d/shared/viewport";
import { within } from "@testing-library/dom";
import { render } from "lit";
import type { SketchShape } from "../../../sketch/sketch";
import { extrusionGuide, inside } from "../extrude-geometry";
import { sheetArea, sketchSheet } from "../sketch-sheet";

const slot: SketchShape = {
  shape: "slot",
  plane: "xy",
  x: 4,
  y: 3,
  spacing: 10,
  width: 6,
  angle: 0,
  overallLength: 16,
  curves: [
    { kind: "line", item: "bottom", from: [4, 0], to: [14, 0] },
    {
      kind: "arc",
      item: "right",
      from: [14, 0],
      to: [14, 6],
      centre: [14, 3],
      radius: 3,
      start: -Math.PI / 2,
      sweep: Math.PI,
    },
    { kind: "line", item: "top", from: [14, 6], to: [4, 6] },
    {
      kind: "arc",
      item: "left",
      from: [4, 6],
      to: [4, 0],
      centre: [4, 3],
      radius: 3,
      start: Math.PI / 2,
      sweep: Math.PI,
    },
  ],
};

test("fit uses the arc extrema and centers the full slot, not only its straight edges", () => {
  const [left, top, width, height] = sheetArea(slot);
  expect(left + width / 2).toBeCloseTo(9);
  expect(top + height / 2).toBeCloseTo(-3);
  expect(width).toBeCloseTo(21.6);
});

function drawnSlot(pending: boolean) {
  const host = document.createElement("div");
  render(
    sketchSheet({
      shape: slot,
      area: sheetArea(slot),
      plane: "xy",
      corner: undefined,
      pending,
      sizeOnRelease: false,
      click: () => undefined,
      move: () => undefined,
    }),
    host,
  );
  return within(host).getByRole("img", { name: "XY sketch canvas" });
}

test("placed and pending slot caps use exact semicircle commands on the sketch sheet", () => {
  const right = ["M", "14", "0", "A", "3", "3", "0", "0", "0", "14", "-6"];
  const left = ["M", "4", "-6", "A", "3", "3", "0", "0", "0", "4", "0"];
  const placed = drawnSlot(false);
  const caps = Array.from(placed.querySelectorAll("path[data-segment]"));
  expect(caps.map((cap) => cap.getAttribute("d")?.split(/\s+/))).toEqual([right, left]);
  expect(placed.querySelectorAll("line[data-segment]")).toHaveLength(2);

  const pending = drawnSlot(true);
  const previewCaps = Array.from(pending.querySelectorAll("path[data-preview]"));
  expect(previewCaps.map((cap) => cap.getAttribute("d")?.split(/\s+/))).toEqual([right, left]);
  expect(pending.querySelectorAll("line[data-preview]")).toHaveLength(2);
  expect(pending.querySelectorAll("[data-segment]")).toHaveLength(0);
});

test("the Extrude and Cut profile picker accepts the round cap but not the corner outside it", () => {
  expect(inside(slot, [16.9, 3], 20)).toBe(true);
  expect(inside(slot, [16.9, 5.9], 20)).toBe(false);
});

const sight: Sight = {
  place: ([x, y, z]) => [20 * x, 20 * y + z, z],
  under: () => [0, 0, 0],
  toward: [0, 0, 1],
  scale: 20,
};

test("both projected slot rims include the rounded tips without seams at their sample points", () => {
  const guide = extrusionGuide(slot, 5, sight);
  for (const rim of [guide.base, guide.top]) {
    const xs = rim.split(" ").map((point) => Number(point.split(",")[0]));
    expect(Math.min(...xs)).toBeCloseTo(20);
    expect(Math.max(...xs)).toBeCloseTo(340);
  }
  expect(guide.sides).toHaveLength(4);
});

test("the depth handle starts at the middle of the slot on either side of the plane", () => {
  expect(extrusionGuide(slot, 5, sight).handle).toMatchObject({ x: 180, y: 65 });
  expect(extrusionGuide(slot, 5, sight, true).handle).toMatchObject({ x: 180, y: 55 });
});
