import { expect, spyOn, test } from "bun:test";
import { fireEvent, within } from "@testing-library/dom";
import { render } from "lit";
import { rectangleProfile } from "../../../sketch/rectangle";
import { roundedCurves } from "../../../sketch/round";
import type { SketchShape } from "../../../sketch/sketch";
import type { Corner } from "../sketch-input";
import { sheetArea, sketchSheet } from "../sketch-sheet";

const shape = { shape: "rectangle", plane: "xy", x: 0, y: 0, width: 48, height: 28 } as const;
const movable = { units: "mm", anchored: false, label: "Position can move" } as const;
const pointer = { pointerId: 1, isPrimary: true, button: 0, clientX: 310, clientY: 140 };

function rounded(): SketchShape {
  const profile = rectangleProfile(shape);
  const curves = profile && roundedCurves(profile.curves, false, [{ after: "left", id: "round", radius: 8 }]);
  if (!curves) throw new Error("Invalid rounded rectangle fixture");
  return { ...shape, curves };
}

function mount(initial: SketchShape = shape) {
  const host = document.createElement("div");
  const updates: { delta: Corner | undefined; done: boolean }[] = [];
  const drag = (delta: Corner | undefined, done: boolean) => updates.push({ delta, done });
  function draw(options: Partial<Parameters<typeof sketchSheet>[0]> = {}) {
    render(
      sketchSheet({
        area: sheetArea(),
        plane: "xy",
        corner: undefined,
        pending: false,
        sizeOnRelease: false,
        shape: initial,
        rectangle: { ...movable, drag },
        click: () => undefined,
        move: () => undefined,
        ...options,
      }),
      host,
    );
    return within(host).getByRole("img", { name: "XY sketch canvas" });
  }
  const canvas = draw();
  // Two pixels per millimetre, with the origin at (290, 160) in the letterboxed sheet.
  canvas.getBoundingClientRect = () => new DOMRect(40, 60, 500, 200);
  const capture = spyOn(canvas, "setPointerCapture").mockImplementation(() => undefined);
  return { canvas, capture, updates, draw };
}

test("a captured drag reports total sketch displacement across Lit updates, then finishes only once", () => {
  const { canvas, capture, updates, draw } = mount();
  fireEvent.pointerDown(canvas, pointer);
  expect(capture).toHaveBeenCalledWith(1);
  fireEvent.pointerMove(canvas, { ...pointer, clientX: 346, clientY: 152 });
  expect(updates).toEqual([{ delta: [18, -6], done: false }]);
  const resumed: typeof updates = [];
  const next = draw({
    shape: { ...shape, x: 18, y: -6 },
    rectangle: { ...movable, drag: (delta, done) => resumed.push({ delta, done }) },
  });
  fireEvent.pointerMove(next, { ...pointer, pointerId: 2 });
  fireEvent.pointerUp(next, { ...pointer, pointerId: 2 });
  fireEvent.pointerMove(next, { ...pointer, clientX: 318 });
  fireEvent.pointerUp(next, { ...pointer, clientX: 300, clientY: 90 });
  fireEvent(next, new PointerEvent("lostpointercapture", pointer));
  expect(resumed).toEqual([
    { delta: [4, 0], done: false },
    { delta: [-5, 25], done: true },
  ]);
});

for (const [end, clientX] of [
  ["pointercancel", pointer.clientX],
  ["lostpointercapture", pointer.clientX],
  ["pointerup", 100],
  ["pointermove", 100],
  ["pointerleave", 0],
] as const) {
  test(`${end} at x=${clientX} cancels and allows a new drag`, () => {
    const { canvas, updates } = mount();
    fireEvent.pointerDown(canvas, pointer);
    fireEvent.pointerMove(canvas, { ...pointer, clientY: 150 });
    fireEvent(canvas, new PointerEvent(end, { ...pointer, clientX }));
    fireEvent.pointerUp(canvas, pointer);
    fireEvent.pointerDown(canvas, pointer);
    fireEvent.pointerUp(canvas, { ...pointer, clientX: 326 });
    expect(updates).toEqual([
      { delta: [0, -5], done: false },
      { delta: undefined, done: true },
      { delta: [8, 0], done: true },
    ]);
  });
}

test("only a primary press inside the actual rounded profile starts a movable rectangle", () => {
  const { canvas, capture, draw, updates } = mount(rounded());
  fireEvent.pointerDown(canvas, { ...pointer, button: 2 });
  fireEvent.pointerDown(canvas, { ...pointer, isPrimary: false });
  fireEvent.pointerDown(canvas, { ...pointer, clientX: 280 });
  fireEvent.pointerDown(canvas, { ...pointer, clientX: 292, clientY: 158 });
  fireEvent.pointerDown(draw({ rectangle: { ...movable, anchored: true, label: "Anchored" } }), pointer);
  fireEvent.pointerUp(canvas, pointer);
  expect(capture).not.toHaveBeenCalled();
  expect(updates).toEqual([]);
  fireEvent.pointerDown(draw(), pointer);
  fireEvent.pointerUp(canvas, { ...pointer, clientX: 320 });
  expect(updates).toEqual([{ delta: [5, 0], done: true }]);
});

test("the full rectangle dimensions and state accompany the rounded outline, not its trimmed side lengths", () => {
  const { canvas } = mount(rounded());
  const arc = canvas.querySelector('[data-segment="round"]')?.getAttribute("d")?.split(/\s+/);
  expect(arc?.slice(0, 6)).toEqual(["M", "0", "-8", "A", "8", "8"]);
  const width = canvas.querySelector('[data-dimension="width"]');
  const height = canvas.querySelector('[data-dimension="height"]');
  expect(width?.textContent).toBe("48 mm");
  expect(height?.textContent).toBe("28 mm");
  expect(Number(width?.getAttribute("x"))).toBe(24);
  expect(Number(width?.getAttribute("y"))).toBeLessThan(-28);
  expect(Number(height?.getAttribute("x"))).toBeGreaterThan(48);
  expect(Number(height?.getAttribute("y"))).toBe(-14);
  const state = canvas.querySelector("[data-rectangle-state]");
  expect(state?.textContent).toBe(movable.label);
  expect(Number(state?.getAttribute("y"))).toBeGreaterThan(0);
});

test("dimension lines span the top and right sides of a translated rectangle", () => {
  const { canvas } = mount({ ...shape, x: -10, y: 5 });
  const path = canvas.querySelector("[data-dimension-lines]")?.getAttribute("d")?.split(/\s+/);
  expect(path?.slice(0, 4)).toEqual(["M", "-10", "-33", "V"]);
  expect(Number(path?.[4])).toBeLessThan(-33);
  expect(path?.slice(5, 10)).toEqual(["H", "38", "V", "-33", "H"]);
  expect(Number(path?.[10])).toBeGreaterThan(38);
  expect(path?.slice(11)).toEqual(["V", "-5", "H", "38"]);
});

test("Fit leaves room for long inch values, with the state only on a placed rectangle", () => {
  const { draw } = mount();
  const square = { ...shape, width: 31.3563, height: 31.3563 };
  const area = sheetArea(square);
  const rectangle = { units: "in", anchored: true, label: "Anchored" } as const;
  const canvas = draw({ shape: square, area, rectangle });
  expect(canvas.hasAttribute("data-anchored")).toBe(true);
  expect(canvas.querySelector("[data-rectangle-state]")?.textContent).toBe(rectangle.label);
  const height = canvas.querySelector('[data-dimension="height"]');
  expect(height?.textContent).toBe("1.2345 in");
  expect(Number(height?.getAttribute("x"))).toBeLessThan(area[0] + area[2]);
  expect(height?.getAttribute("text-anchor")).toBe("middle");
  expect(height?.hasAttribute("transform")).toBe(true);
  const preview = draw({ shape: square, area, rectangle: { ...rectangle, anchored: false, label: "" }, pending: true });
  expect(preview.querySelector('[data-dimension="width"]')?.textContent).toBe("1.2345 in");
  expect(preview.querySelector("[data-rectangle-state]")).toBeNull();
  expect(draw({ rectangle: undefined }).querySelectorAll("[data-dimension]")).toHaveLength(0);
});
