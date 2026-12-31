import { expect, test } from "bun:test";
import type { ViewportView } from "@prism3d/shared/viewport-view";
import { fireEvent, getAllByRole, getByRole, queryByRole } from "@testing-library/dom";
import { render } from "lit";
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
  expect(view.bodies.map(({ id }) => String(id))).toEqual(["path:outer", "path:top", "path:travel"]);
});
