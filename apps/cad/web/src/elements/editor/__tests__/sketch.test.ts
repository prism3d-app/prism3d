import { afterEach, expect, spyOn, test } from "bun:test";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import { OtherEngine } from "../../../build/__tests__/steps";
import { EMPTY_DESIGN } from "../../../design/design";
import { LocalWorker } from "../../../open/__tests__/workers";
import { OpenDesign } from "../../../open/open-design";
import { element } from "../editor";
import { byPoints, emptySketch } from "../sketch-input";
import { pointOnSheet, sheetArea } from "../sketch-sheet";

customElements.get("cad-editor") ?? customElements.define("cad-editor", element);

afterEach(() => document.body.replaceChildren());

async function mount(designValue = EMPTY_DESIGN, origin: ConstructorParameters<typeof OpenDesign>[2] = {}) {
  const design = new OpenDesign(
    "Sketch drawing",
    designValue,
    origin,
    () =>
      new LocalWorker({
        start: async () => new OtherEngine(),
      }),
  );
  const editor = Object.assign(new element(), { design });
  document.body.append(editor);
  const needs = within(editor);
  const button = (name: string) => {
    const button = [...editor.querySelectorAll("button")].find((node) => node.textContent?.trim() === name);
    if (!button) throw new Error(`Missing ${name} button`);
    return button;
  };
  const press = async (name: string) => {
    fireEvent.click(button(name));
    await editor.updateComplete;
  };
  const start = async (plane: string) => {
    await press("Sketch");
    await press(plane);
    fireEvent.submit(needs.getByRole("form", { name: "Choose a sketch plane", hidden: true }));
    await editor.updateComplete;
  };
  const type = async (name: string, value: string) => {
    fireEvent.input(needs.getByLabelText(name), { target: { value } });
    await editor.updateComplete;
  };
  const finish = async () => {
    const form = editor.querySelector(".cad-editor-sketch-card");
    if (!form) throw new Error("Missing rectangle form");
    fireEvent.submit(form);
    await editor.updateComplete;
  };
  await design.opened;
  await waitFor(() => expect(design.shown.isBuilding).toBe(false));
  await editor.updateComplete;
  return { design, editor, needs, button, press, start, type, finish };
}

test("exact input adds a native sketch and reopening edits the same step on its plane", async () => {
  const { design, editor, start, type, finish, press, needs } = await mount({ ...EMPTY_DESIGN, units: "in" });
  try {
    await start("YZ");
    await type("Corner Y", "-1");
    await type("Width", "2");
    await type("Height", "28 mm");
    const before = editor.querySelector(".cad-editor-sketch-sheet")?.getAttribute("viewBox");
    await press("Fit rectangle");
    expect(editor.querySelector(".cad-editor-sketch-sheet")?.getAttribute("viewBox")).not.toBe(before);
    await finish();
    await waitFor(() => expect(design.shown.state.design.steps).toHaveLength(1));
    await waitFor(() => expect(!!editor.querySelector(".cad-editor-sketch-card")).toBe(false));
    const [step] = design.shown.state.design.steps;
    expect(step).toMatchObject({
      type: "sketch",
      input: { shape: "rectangle", plane: "yz", x: "-1 in", y: "0 in", width: "2 in", height: "28 mm" },
    });
    expect(design.drawing.bodies).toHaveLength(0);
    await press("Sketch 1");
    expect((needs.getByLabelText("Width") as HTMLInputElement).value).toBe("2 in");
    await type("Height", "32 mm");
    await finish();
    await waitFor(() => expect(design.shown.state.design.steps[0]?.input["height"]).toBe("32 mm"));
    expect(design.shown.state.design.steps).toHaveLength(1);
    expect(design.shown.state.design.steps[0]?.id).toBe(step?.id);
  } finally {
    design.close();
  }
});

test("invalid dimensions stay local, and Escape cancels without an undo entry", async () => {
  const { design, editor, start, type, finish, needs } = await mount();
  try {
    await start("XZ");
    await type("Width", "0");
    await type("Height", "28 mm");
    await finish();
    expect(needs.getByRole("alert", { hidden: true })).toBeTruthy();
    fireEvent.keyDown(needs.getByLabelText("Width"), { key: "Escape" });
    await editor.updateComplete;
    expect(needs.queryByRole("form", { name: "Rectangle", hidden: true })).toBeNull();
    expect(design.shown.state.design.steps).toHaveLength(0);
    expect(design.shown.canUndo).toBe(false);
  } finally {
    design.close();
  }
});

test("pointer mapping shares the SVG scale and excludes letterboxed space", () => {
  const viewport = { left: 40, top: 60, width: 500, height: 200 };
  const area = sheetArea();
  expect(pointOnSheet(viewport, area, 290, 160)).toEqual([0, -0]);
  expect(pointOnSheet(viewport, area, 310, 120)).toEqual([10, 20]);
  expect(pointOnSheet(viewport, area, 60, 90)).toBeUndefined();
  expect(pointOnSheet({ ...viewport, height: 0 }, area, 290, 160)).toBeUndefined();
  expect(byPoints(emptySketch("rectangle", "xz"), [10, 20], [-20, 4], "mm")).toEqual({
    shape: "rectangle",
    plane: "xz",
    x: "-20 mm",
    y: "4 mm",
    width: "30 mm",
    height: "16 mm",
  });
});

test("clicking corners previews locally, and Escape cancels the pending corner before leaving", async () => {
  const { design, editor, start, finish, needs } = await mount();
  try {
    await start("XY");
    const canvas = needs.getByRole("img", { name: "XY sketch canvas", hidden: true });
    canvas.getBoundingClientRect = () => new DOMRect(40, 60, 500, 200);
    const outlines = () => canvas.querySelectorAll(".cad-editor-sketch-outline");
    fireEvent.click(canvas, { clientX: 290, clientY: 160 });
    fireEvent.pointerMove(canvas, { clientX: 350, clientY: 120 });
    await editor.updateComplete;
    expect(outlines()[0]?.hasAttribute("data-preview")).toBe(true);
    fireEvent.pointerLeave(canvas);
    await editor.updateComplete;
    expect(outlines()).toHaveLength(0);
    fireEvent.keyDown(canvas, { key: "Escape" });
    await editor.updateComplete;
    expect(canvas.querySelector(".cad-editor-sketch-corner")).toBeNull();
    expect(needs.getByRole("form", { name: "Rectangle", hidden: true })).toBeTruthy();
    fireEvent.click(canvas, { clientX: 350, clientY: 120 });
    fireEvent.click(canvas, { clientX: 350, clientY: 120 });
    fireEvent.click(canvas, { clientX: 290, clientY: 160 });
    await editor.updateComplete;
    expect(outlines()[0]?.getAttribute("width")).toBe("30");
    expect(outlines()[0]?.hasAttribute("data-preview")).toBe(false);
    expect(design.shown.state.design.steps).toHaveLength(0);
    await finish();
    await waitFor(() => expect(design.shown.state.design.steps).toHaveLength(1));
  } finally {
    design.close();
  }
});

test("an edit that loses its worker response is retained for retry; a stale draft is not submitted", async () => {
  const { design, start, type, finish, needs, press } = await mount();
  try {
    await start("XY");
    await type("Width", "48");
    await type("Height", "28");
    const run = spyOn(design, "run").mockResolvedValueOnce(undefined);
    await finish();
    await waitFor(() => expect(needs.getByRole("alert", { hidden: true })).toBeTruthy());
    expect((needs.getByLabelText("Width") as HTMLInputElement).value).toBe("48");
    await design.run({ type: "parameter.add", name: "span", kind: "length", value: "12 mm" });
    await waitFor(() => expect(design.shown.state.design.parameters).toHaveLength(1));
    const attempts = run.mock.calls.length;
    await finish();
    expect(run).toHaveBeenCalledTimes(attempts);
    expect(design.shown.state.design.steps).toHaveLength(0);
    await press("Cancel sketch");
    expect(needs.queryByRole("form", { name: "Rectangle", hidden: true })).toBeNull();
  } finally {
    design.close();
  }
});

test("circle sizing uses the center and radius, and placement is not a committed step", async () => {
  const { design, editor, start, press, type, finish, needs } = await mount();
  try {
    await start("XY");
    await press("Circle");
    await press("Rectangle");
    await press("Circle");
    await type("Center X", "5");
    await type("Diameter", "-1");
    await finish();
    expect(needs.getByRole("alert", { hidden: true })).toBeTruthy();
    await type("Diameter", "24");
    await finish();
    expect(design.shown.state.design.steps).toHaveLength(0);
    const circle = editor.querySelector(".cad-editor-sketch-outline");
    expect(circle?.getAttribute("cx")).toBe("5");
    expect(circle?.getAttribute("r")).toBe("12");
    expect(circle?.hasAttribute("data-preview")).toBe(false);
    await finish();
    await waitFor(() => expect(design.shown.state.design.steps[0]?.input["diameter"]).toBe("24 mm"));
    await waitFor(() => expect(!!editor.querySelector(".cad-editor-sketch-card")).toBe(false));
    await press("Sketch 1");
    await type("Diameter", "32");
    await finish();
    await waitFor(() => expect(design.shown.state.design.steps[0]?.input["diameter"]).toBe("32 mm"));
    expect(design.shown.state.design.steps[0]?.input["x"]).toBe("5 mm");
    expect(design.drawing.bodies).toHaveLength(0);
  } finally {
    design.close();
  }
});

test("editing a version-one rectangle keeps its input format", async () => {
  const step = {
    id: "s_rect",
    type: "sketch",
    version: 1,
    name: "Old rectangle",
    enabled: true,
    madeBy: "person",
    input: { plane: "xy", x: "0 mm", y: "0 mm", width: "6 mm", height: "3 mm" },
  } as const;
  const { design, press, type, finish } = await mount({ ...EMPTY_DESIGN, steps: [step] });
  try {
    await press("Old rectangle");
    await type("Width", "8 mm");
    await finish();
    await waitFor(() => expect(design.shown.state.design.steps[0]?.input["width"]).toBe("8 mm"));
    expect(design.shown.state.design.steps[0]).toEqual({ ...step, input: { ...step.input, width: "8 mm" } });
  } finally {
    design.close();
  }
});

test("releasing the primary pointer sizes the circle from its picked center", async () => {
  const { design, editor, start, press, needs } = await mount();
  try {
    await start("XY");
    await press("Circle");
    const sheet = needs.getByRole("img", { name: "XY sketch canvas", hidden: true });
    const capture = spyOn(sheet, "setPointerCapture").mockImplementation(() => undefined);
    sheet.getBoundingClientRect = () => new DOMRect(40, 60, 500, 200);
    const pointer = { clientX: 290, clientY: 160, pointerId: 1, isPrimary: true, button: 0 };
    fireEvent.pointerDown(sheet, pointer);
    expect(capture).toHaveBeenCalledWith(1);
    fireEvent.pointerUp(sheet, pointer);
    fireEvent.pointerMove(sheet, { ...pointer, clientX: 314 });
    await editor.updateComplete;
    expect(sheet.querySelector(".cad-editor-sketch-outline")?.hasAttribute("data-preview")).toBe(true);
    fireEvent.pointerUp(sheet, { ...pointer, clientX: 314 });
    await editor.updateComplete;
    expect(sheet.querySelector(".cad-editor-sketch-outline")?.getAttribute("r")).toBe("12");
    expect(sheet.querySelector(".cad-editor-sketch-outline")?.hasAttribute("data-preview")).toBe(false);
    expect(design.shown.state.design.steps).toHaveLength(0);
  } finally {
    design.close();
  }
});
