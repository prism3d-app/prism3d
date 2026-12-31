import { expect, test } from "bun:test";
import type { ViewportView } from "@prism3d/shared/viewport-view";
import { fireEvent, getAllByRole, getByRole, queryByRole } from "@testing-library/dom";
import { render } from "lit";
import { commandedSpeedPath, constantSpeedPath } from "../../../toolpath/__tests__/commanded-speed-fixture";
import { manualFilamentPath } from "../../../toolpath/__tests__/manual-filament-fixture";
import { parseToolpath } from "../../../toolpath/parse";
import { ToolpathPreview } from "../toolpath-preview";

function mount(text: string) {
  const parsed = parseToolpath(new TextEncoder().encode(text));
  if (parsed.status !== "toolpath") throw new Error(parsed.status);
  const preview = new ToolpathPreview(parsed.path);
  const host = document.createElement("div");
  const view = document.createElement("div") as unknown as ViewportView;
  const update = () => render(preview.render(update), host);
  preview.attach(view);
  update();
  return { host, view };
}

test("filament changes colors, not the batches, bounds, move or purpose filters", () => {
  const { host, view } = mount(manualFilamentPath);
  const lineType = getByRole(host, "button", { name: "Line type" });
  const filament = getByRole(host, "button", { name: "Filament" });
  expect(lineType.getAttribute("aria-pressed")).toBe("true");
  const outer = getByRole(host, "checkbox", { name: "Outer wall" });
  fireEvent.change(outer);
  const before = view.bodies;
  expect(before[0]?.color).toEqual(before[1]?.color);
  filament.click();
  expect(filament.getAttribute("aria-pressed")).toBe("true");
  expect(getAllByRole(getByRole(host, "group", { name: "Filament" }), "listitem")).toHaveLength(2);
  expect(view.bodies.map(({ color }) => color)).toEqual([
    [0.14, 0.56, 0.82],
    [1, 0.54, 0.12],
    [1, 0.54, 0.12],
    before[3]?.color,
  ]);
  expect(view.bodies.map(({ lineRange }) => lineRange)).toEqual([
    [0, 0],
    [0, 0],
    [0, 2],
    [0, 2],
  ]);
  expect(view.bodies.every(({ geometry }, index) => geometry === before[index]?.geometry)).toBe(true);
  lineType.click();
  expect(view.bodies).toEqual(before);
  expect(queryByRole(host, "group", { name: "Filament" })).toBeNull();
});

test("no attribution keeps only the unchanged line-type key", () => {
  const { host, view } = mount(manualFilamentPath.replace(" = 1", " = 0"));
  expect(queryByRole(host, "group", { name: "Color by" })).toBeNull();
  expect(queryByRole(host, "group", { name: "Filament" })).toBeNull();
  expect(getByRole(host, "checkbox", { name: "Outer wall" })).not.toBeNull();
  expect(queryByRole(host, "button", { name: "Speed" })).toBeNull();
  expect(view.bodies.map(({ id }) => String(id))).toEqual(["path:outer", "path:top", "path:travel"]);
});

test("speed recolors the same geometry and keeps line type and filament independently selectable", () => {
  const text = manualFilamentPath.replace("G1 X52 E1", "G1 X52 E1 F1800").replace("G1 X48 E1", "G1 X48 E1 F5400");
  const { host, view } = mount(text);
  const original = view.bodies;
  getByRole(host, "button", { name: "Speed" }).click();
  const results = getByRole(host, "complementary", { name: "Results" });
  expect(getAllByRole(getByRole(results, "group", { name: "Speed" }), "listitem")).toHaveLength(2);
  const swatchCount = () => getByRole(results, "group", { name: "Line type" }).querySelectorAll("li span").length;
  expect(swatchCount()).toBe(1); // Only travel keeps its line-type swatch.
  expect(view.bodies[0]?.color).toEqual([58 / 255, 148 / 255, 222 / 255]);
  expect(view.bodies[1]?.color).toEqual([126 / 255, 141 / 255, 158 / 255]);
  expect(view.bodies.every(({ geometry }, index) => geometry === original[index]?.geometry)).toBe(true);
  getByRole(host, "button", { name: "Filament" }).click();
  expect(queryByRole(results, "group", { name: "Speed" })).toBeNull();
  expect(view.bodies[0]?.color).toEqual([0.14, 0.56, 0.82]);
  expect(view.bodies[1]?.color).toEqual([0.14, 0.56, 0.82]);
  getByRole(host, "button", { name: "Line type" }).click();
  expect(view.bodies).toEqual(original);
  expect(swatchCount()).toBe(3);
});

test.each([
  [commandedSpeedPath, ["30 mm/s", "70 mm/s", "110–111 mm/s", "150 mm/s", "200 mm/s"]],
  [constantSpeedPath, ["42 mm/s"]],
] as const)("the legend lists only occupied commanded feed bands", (text, labels) => {
  const { host } = mount(text);
  const colors = getByRole(host, "group", { name: "Color by" });
  expect(queryByRole(colors, "button", { name: "Filament" })).toBeNull();
  getByRole(colors, "button", { name: "Speed" }).click();
  const legend = getByRole(host, "group", { name: "Speed" });
  expect(getAllByRole(legend, "listitem").map((item) => item.textContent?.trim())).toEqual([...labels]);
});
