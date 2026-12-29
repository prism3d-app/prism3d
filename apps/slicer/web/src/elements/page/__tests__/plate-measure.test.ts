import { afterEach, expect, spyOn, test } from "bun:test";
import { bodyId, NO_MARKS, type Sight, type ViewBody } from "@prism3d/shared/viewport";
import { ViewportView } from "@prism3d/shared/viewport-view";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import { PlateMeasure } from "../plate-measure";

if (!customElements.get("viewport-view")) customElements.define("viewport-view", ViewportView);

const body: ViewBody = {
  id: bodyId("part"),
  geometry: { points: new Float32Array([0, 0, 0, 12, 0, 0, 0, 12, 0]) },
};

const under: Sight = { scale: 1, place: (value) => value, under: (x, y) => [x, y, 0], toward: [0, 0, 1] };

function measuring(bodies: readonly ViewBody[] | undefined = [body]) {
  const view = new ViewportView();
  // The browser suite covers the real mounted viewport. Here control its sight without allocating WebGL.
  Object.defineProperty(view, "sight", { value: under, configurable: true });
  const controller = new PlateMeasure(view);
  const tools = view.tools;
  if (!tools) throw new Error("Measure controls were not placed");
  document.body.append(tools);
  const toggle = within(tools).getByRole("button", { name: "Measure" });
  const click = (x: number, y: number, count = 1) =>
    view.dispatchEvent(new CustomEvent("viewport-click", { detail: { x, y, count } }));
  const panel = () => {
    const node = view.toolPanel;
    if (!node) throw new Error("Measure panel is not open");
    return within(node);
  };
  controller.show(bodies);
  return { view, controller, toggle, click, panel };
}

afterEach(() => document.body.replaceChildren());

test("only surface hits become points, and pressing Escape removes the view marks", () => {
  const { view, controller, toggle, click, panel } = measuring();
  click(1, 1);
  expect(view.marks).toBe(NO_MARKS);
  fireEvent.click(toggle);
  expect(panel().getByText("Click the first location on a visible model surface.")).toBeTruthy();
  click(18, 18);
  expect(panel().getByText(/No model surface at that location/)).toBeTruthy();
  click(1, 1);
  click(2, 2, 2);
  expect(view.marks.strokes).toHaveLength(1);
  click(4, 5);
  expect(view.marks.strokes).toHaveLength(2);
  expect(panel().getByText("5.00 mm")).toBeTruthy();
  expect(panel().getByText("0.00°")).toBeTruthy();
  expect(panel().getByText(/Approximate/)).toBeTruthy();
  fireEvent.click(panel().getByRole("button", { name: "Clear measured points" }));
  expect(view.marks).toBe(NO_MARKS);
  click(1, 1);
  const key = new KeyboardEvent("keydown", { key: "Escape", cancelable: true });
  controller.escape(key);
  expect(key.defaultPrevented).toBe(true);
  expect(view.marks).toBe(NO_MARKS);
  expect(view.toolPanel).toBeUndefined();
  expect(document.activeElement).toBe(toggle);
  controller.dispose();
});

test("plate changes discard picks and leave no measurements for an empty or unsupported view", () => {
  const { view, controller, toggle, click, panel } = measuring();
  fireEvent.click(toggle);
  click(1, 1);
  controller.show([]);
  expect(view.toolPanel).toBeUndefined();
  expect(view.marks).toBe(NO_MARKS);
  fireEvent.click(toggle);
  expect(panel().getByText("This plate has no model surfaces to measure.")).toBeTruthy();
  const dense = { ...body, geometry: { ...body.geometry, triangles: new Uint32Array(300_003) } };
  controller.show([dense]);
  fireEvent.click(toggle);
  expect(panel().getByText("This plate has too many mesh triangles to measure here.")).toBeTruthy();
  controller.show([body]);
  const notice = document.createElement("p");
  notice.className = "viewport-view-notice";
  view.append(notice);
  fireEvent.click(toggle);
  click(1, 1);
  expect(panel().getByText("Measure is unavailable without a 3D preview.")).toBeTruthy();
  controller.show(undefined);
  expect(toggle.hasAttribute("disabled")).toBe(true);
  controller.dispose();
});

test("Copy uses the displayed unit, and a refused copy leaves the value available", async () => {
  const { controller, toggle, click, panel } = measuring();
  const write = spyOn(navigator.clipboard, "writeText").mockResolvedValueOnce().mockRejectedValueOnce(new Error());
  try {
    fireEvent.click(toggle);
    click(1, 1);
    click(4, 5);
    const copy = panel().getByRole("button", { name: "Copy point distance" });
    fireEvent.click(copy);
    await waitFor(() => expect(panel().getByText("Copied.")).toBeTruthy());
    expect(write).toHaveBeenCalledWith("5.00 mm");
    fireEvent.click(copy);
    await waitFor(() => expect(panel().getByText(/Couldn’t copy/)).toBeTruthy());
    expect(panel().getByText("5.00 mm")).toBeTruthy();
    fireEvent.click(panel().getByRole("button", { name: "Close Measure" }));
    expect(document.activeElement).toBe(toggle);
  } finally {
    write.mockRestore();
    controller.dispose();
  }
});

test("clicking a face and then its edge keeps both feature picks and allows copying a single feature reading", async () => {
  const { view, controller, toggle, click, panel } = measuring();
  const write = spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  try {
    fireEvent.click(toggle);
    const tools = view.tools;
    if (!tools) throw new Error("Measure controls were not placed");
    const kind = within(tools).getByRole("combobox", { name: "Measure pick type" });
    fireEvent.change(kind, { target: { value: "face" } });
    click(4, 4);
    expect(panel().getByText("72.00 mm²")).toBeTruthy();
    fireEvent.click(panel().getByRole("button", { name: "Copy area" }));
    await waitFor(() => expect(write).toHaveBeenCalledWith("72.00 mm²"));
    fireEvent.change(kind, { target: { value: "edge" } });
    click(0.1, 4);
    expect(panel().getByText("Planar face 1")).toBeTruthy();
    expect(panel().getByText("Mesh edge 2")).toBeTruthy();
    expect(panel().getByText("0.00 mm")).toBeTruthy();
    expect(view.marks.strokes).toHaveLength(2);
    controller.show([body]);
    fireEvent.click(toggle);
    expect((within(tools).getByRole("combobox", { name: "Measure pick type" }) as HTMLSelectElement).value).toBe(
      "point",
    );
  } finally {
    write.mockRestore();
    controller.dispose();
  }
});
