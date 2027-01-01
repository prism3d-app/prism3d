import { expect, test } from "bun:test";
import { plateLines } from "../../../placement/plate-grid";
import { Panels, panelKey } from "../panels";

test("the smaller layout swaps panels, and hiding both restores the last choice", () => {
  const panels = new Panels();
  const shown = () => [panels.shows("plates"), panels.shows("settings")];
  expect(shown()).toEqual([true, true]);
  panels.small = true;
  expect(shown()).toEqual([true, false]);
  panels.toggle("settings");
  expect(shown()).toEqual([false, true]);
  panels.toggleAll();
  expect(shown()).toEqual([false, false]);
  panels.toggleAll();
  expect(shown()).toEqual([false, true]);
  panels.small = false;
  expect(shown()).toEqual([true, true]);
  panels.toggle("settings");
  expect(shown()).toEqual([true, false]);
});

test("panel shortcuts stay outside typing, dialogs and browser combinations", () => {
  expect(panelKey(new KeyboardEvent("keydown", { key: "H", shiftKey: true }))).toBe("both");
  expect(panelKey(new KeyboardEvent("keydown", { key: "[" }))).toBe("plates");
  expect(panelKey(new KeyboardEvent("keydown", { key: "]" }))).toBe("settings");
  expect(panelKey(new KeyboardEvent("keydown", { key: "]", ctrlKey: true }))).toBeUndefined();
  expect(panelKey(new KeyboardEvent("keydown", { key: "h" }))).toBeUndefined();
  const input = document.createElement("input");
  let result: ReturnType<typeof panelKey>;
  input.addEventListener("keydown", (event) => {
    result = panelKey(event);
  });
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "[" }));
  expect(result).toBeUndefined();
});

test("grid strokes stop at notches instead of tracing a guessed rectangular bed", () => {
  const outline = [
    [0, 0],
    [30, 0],
    [30, 30],
    [20, 30],
    [20, 10],
    [10, 10],
    [10, 30],
    [0, 30],
  ] as const;
  const [edge, grid] = plateLines(outline, [
    [0, 0, 0],
    [30, 30, 0],
  ]);
  expect(edge?.geometry.points.length).toBe(48);
  const points = grid?.geometry.points;
  if (!points) throw new Error("Missing grid");
  const horizontal = [];
  for (let i = 0; i < points.length; i += 6) {
    if (points[i + 1] === 20 && points[i + 4] === 20) horizontal.push([points[i], points[i + 3]]);
  }
  expect(horizontal).toEqual([
    [0, 10],
    [20, 30],
  ]);
});

test("an outline between grid lines does not produce an empty draw primitive", () => {
  expect(
    plateLines(
      [
        [2, 2],
        [3, 2],
        [2, 3],
      ],
      [
        [2, 2, 0],
        [3, 3, 0],
      ],
    ),
  ).toHaveLength(1);
});
