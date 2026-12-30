import { afterEach, expect, spyOn, test } from "bun:test";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import { OtherEngine } from "../../../build/__tests__/steps";
import { EMPTY_DESIGN } from "../../../design/design";
import { LocalWorker } from "../../../open/__tests__/workers";
import { OpenDesign } from "../../../open/open-design";
import { element } from "../editor";
import { nextLineId } from "../line-draft";
import { nextId } from "../path-draft";
import { opposite } from "../rectangle-draft";
import { emptySketch } from "../sketch-input";
import { pointOnSheet, sheetArea } from "../sketch-sheet";

customElements.get("cad-editor") ?? customElements.define("cad-editor", element);

afterEach(() => document.body.replaceChildren());

test("continuing a rounded chain reserves the round ID even if a client used a segment-style name", () => {
  const anchor = { plane: "xy", x: "0 mm", y: "0 mm" } as const;
  const segments = [
    { id: "lead", length: "10 mm", angle: "0 deg" },
    { id: "turn", length: "10 mm", angle: "90 deg" },
  ];
  const round = { after: "lead", radius: "2 mm" };
  expect(nextLineId({ ...anchor, shape: "line", segments, rounds: [{ ...round, id: "line_3" }] })).toBe("line_4");
  expect(
    nextId({
      ...anchor,
      shape: "path",
      segments: segments.map((segment) => ({ ...segment, kind: "line" })),
      rounds: [{ ...round, id: "segment_3" }],
    }),
  ).toBe("segment_4");
});

// While the worker finishes, report presence rather than formatting the whole DOM on retry.
function waitForSketchClose(editor: Element) {
  return waitFor(() => expect(editor.querySelector(".cad-editor-sketch-card") === null).toBe(true));
}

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

test("a polygon previews from a picked center with the edited count and stays out of history until finish", async () => {
  const { design, editor, needs, start, press, type } = await mount();
  try {
    await start("XY");
    await press("Polygon");
    const canvas = editor.querySelector(".cad-editor-sketch-sheet");
    if (!canvas) throw new Error("Missing polygon canvas");
    canvas.getBoundingClientRect = () => new DOMRect(40, 60, 500, 200);
    const pick = async (clientX: number, clientY: number) => {
      fireEvent.click(canvas, { clientX, clientY });
      await editor.updateComplete;
    };
    await pick(290, 160);
    await type("Sides", "5");
    await pick(290, 160);
    expect(needs.getByRole("alert", { hidden: true })).toBeTruthy();
    fireEvent.pointerMove(canvas, { clientX: 290, clientY: 130 });
    await editor.updateComplete;
    expect(canvas.querySelectorAll("line[data-preview]")).toHaveLength(5);
    await pick(290, 130);
    expect(canvas.querySelectorAll("line[data-segment]")).toHaveLength(5);
    expect(design.shown.state.design.steps).toHaveLength(0);
    await press("Finish sketch");
    await waitFor(() =>
      expect(design.shown.state.design.steps[0]?.input).toEqual({
        shape: "polygon",
        plane: "xy",
        x: "0 mm",
        y: "0 mm",
        sides: "5",
        radius: "15 mm",
        angle: "90 deg",
      }),
    );
    expect(design.drawing.bodies).toHaveLength(0);
  } finally {
    design.close();
  }
});

test("an invalid exact polygon stays editable and cannot be finished", async () => {
  const { design, needs, start, press, type, finish } = await mount();
  try {
    await start("XZ");
    await press("Polygon");
    await type("Sides", "2");
    await type("Corner radius", "5");
    await finish();
    expect(needs.getByRole("alert", { hidden: true })).toBeTruthy();
    expect(needs.getByLabelText("Sides")).toHaveProperty("value", "2");
    expect(design.shown.state.design.steps).toHaveLength(0);
  } finally {
    design.close();
  }
});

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
  const rectangle = emptySketch("rectangle", "xz");
  if (rectangle.shape !== "rectangle") throw new Error("Expected a rectangle draft");
  expect(opposite(rectangle, [10, 20], [-20, 4], EMPTY_DESIGN)).toEqual({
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

test("typing a driving width upgrades a version-one rectangle without constraining its height", async () => {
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
    expect(design.shown.state.design.steps[0]).toEqual({
      ...step,
      version: 13,
      input: { ...step.input, shape: "rectangle", width: "8 mm", driving: "width" },
    });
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

test("a keyboard line keeps placed segments when its pending preview is canceled and reopens to close", {
  timeout: 15_000,
}, async () => {
  const { design, editor, start, press, type, finish, needs } = await mount();
  const segments = () =>
    [...editor.querySelectorAll("[data-segment]")].map((line) => line.getAttribute("data-segment"));
  try {
    await start("YZ");
    await press("Line");
    const startPoint = needs.getByRole("application", { name: "YZ sketch canvas", hidden: true });
    fireEvent.keyDown(startPoint, { key: "ArrowRight" });
    await editor.updateComplete;
    fireEvent.keyDown(startPoint, { key: "Enter" });
    await editor.updateComplete;
    await type("Length", "-18");
    await finish();
    expect(needs.getByRole("alert", { hidden: true })).toBeTruthy();
    await type("Length", "18");
    await finish();
    await type("Length", "12");
    await type("Angle", "90");
    await finish();
    await type("Length", "7");
    expect(editor.querySelectorAll("line[data-preview]")).toHaveLength(1);
    fireEvent.keyDown(needs.getByLabelText("Length"), { key: "Escape" });
    await editor.updateComplete;
    expect(editor.querySelectorAll("line[data-preview]")).toHaveLength(0);
    expect(segments()).toEqual(["line_1", "line_2"]);

    await press("Finish sketch");
    await waitFor(() => expect(design.shown.state.design.steps).toHaveLength(1));
    const before = design.shown.state.design.steps[0];
    if (!before) throw new Error("Expected a saved line sketch");
    expect(before.input).toEqual({
      shape: "line",
      plane: "yz",
      x: "1 mm",
      y: "0 mm",
      segments: [
        { id: "line_1", length: "18 mm", angle: "0 deg", driving: "length" },
        { id: "line_2", length: "12 mm", angle: "90 deg", driving: "both" },
      ],
    });
    await waitForSketchClose(editor);
    await press("Sketch 1");
    await press("Close with a line");
    expect(segments()).toEqual(["line_1", "line_2", "line_3"]);
    await press("Finish sketch");
    await waitFor(() =>
      expect(design.shown.state.design.steps[0]).toEqual({
        ...before,
        input: { ...before.input, close: "line_3" },
      }),
    );
    expect(design.drawing.bodies).toHaveLength(0);
  } finally {
    design.close();
  }
});

test("Escape clears an unplaced start, then leaves the line tool without making a step", async () => {
  const { design, editor, start, press, needs } = await mount();
  try {
    await start("XY");
    await press("Line");
    const getCanvas = () => needs.getByRole("application", { name: "XY sketch canvas", hidden: true });
    fireEvent.keyDown(getCanvas(), { key: "Enter" });
    await editor.updateComplete;
    expect(needs.getByLabelText("Length")).toBeTruthy();
    fireEvent.keyDown(needs.getByLabelText("Length"), { key: "Escape" });
    await editor.updateComplete;
    expect(getCanvas()).toBeTruthy();
    fireEvent.keyDown(getCanvas(), { key: "Escape" });
    await editor.updateComplete;
    expect(editor.querySelector(".cad-editor-sketch-card")).toBeNull();
    expect(design.shown.state.design.steps).toEqual([]);
  } finally {
    design.close();
  }
});

test("only the marked start closes a pointer chain, and a crossing close leaves its segments intact", async () => {
  const { design, editor, start, press } = await mount();
  try {
    await start("XY");
    await press("Line");
    const canvas = editor.querySelector(".cad-editor-sketch-sheet");
    if (!canvas) throw new Error("Missing line canvas");
    canvas.getBoundingClientRect = () => new DOMRect(40, 60, 500, 200);
    const pick = (x: number, y: number) => fireEvent.click(canvas, { clientX: 290 + x * 2, clientY: 160 - y * 2 });
    pick(0, 0);
    await editor.updateComplete;
    fireEvent.pointerMove(canvas, { clientX: 314, clientY: 136 });
    await editor.updateComplete;
    expect(canvas.querySelector("line[data-preview]")).not.toBeNull();
    fireEvent.pointerLeave(canvas);
    await editor.updateComplete;
    expect(canvas.querySelector("line[data-preview]")).toBeNull();
    pick(12, 12);
    pick(1, 12);
    pick(12, 1);
    await editor.updateComplete;
    const marker = canvas.querySelector(".cad-editor-line-start");
    if (!marker) throw new Error("Missing explicit close target");
    fireEvent.click(marker);
    await editor.updateComplete;
    expect(editor.querySelector("[role=alert]")).not.toBeNull();
    expect(canvas.querySelectorAll("[data-segment]")).toHaveLength(3);
    expect(editor.querySelector("[data-outline]")?.getAttribute("data-outline")).toBe("open");
    await press("Finish sketch");
    await waitFor(() => expect(design.shown.state.design.steps).toHaveLength(1));
    expect(design.shown.state.design.steps[0]?.input["close"]).toBeUndefined();
  } finally {
    design.close();
  }
});

test("an exact center arc keeps its identity when closed and edited after reopening", { timeout: 15_000 }, async () => {
  const { design, editor, start, press, type, finish, needs } = await mount();
  try {
    await start("XY");
    await press("Center arc");
    const canvas = needs.getByRole("application", { name: "XY sketch canvas", hidden: true });
    fireEvent.keyDown(canvas, { key: "ArrowRight", shiftKey: true });
    await editor.updateComplete;
    fireEvent.keyDown(canvas, { key: "Enter" });
    await editor.updateComplete;
    await type("Radius", "12");
    await type("Start angle", "90");
    await type("Sweep", "0");
    await finish();
    expect(needs.getByRole("alert", { hidden: true })).toBeTruthy();
    await type("Sweep", "-180");
    expect(editor.querySelector("path[data-preview]")).not.toBeNull();
    await finish();
    expect(editor.querySelector('path[data-segment="segment_1"]')).not.toBeNull();
    expect(design.shown.state.design.steps).toHaveLength(0);
    await press("Close with a line");
    expect(editor.querySelector('line[data-segment="segment_2"]')).not.toBeNull();
    await press("Finish sketch");
    await waitFor(() =>
      expect(design.shown.state.design.steps[0]?.input).toEqual({
        shape: "path",
        plane: "xy",
        x: "10 mm",
        y: "0 mm",
        close: "segment_2",
        segments: [{ kind: "arc", id: "segment_1", radius: "12 mm", start: "90 deg", sweep: "-180 deg" }],
      }),
    );
    await waitForSketchClose(editor);
    await press("Sketch 1");
    await press("Edit arc 1");
    expect((needs.getByLabelText("Radius") as HTMLInputElement).value).toBe("12 mm");
    expect(needs.getByLabelText("Center X")).toHaveProperty("value", "10 mm");
    await type("Center X", "11");
    await type("Radius", "15");
    await finish();
    await press("Finish sketch");
    await waitFor(() =>
      expect(design.shown.state.design.steps[0]?.input).toMatchObject({
        x: "11 mm",
        segments: [{ kind: "arc", id: "segment_1", radius: "15 mm", start: "90 deg", sweep: "-180 deg" }],
      }),
    );
  } finally {
    design.close();
  }
});

test("a line chain can continue with a picked arc without moving its shared vertex", async () => {
  const { design, editor, start, press, type, finish } = await mount();
  try {
    await start("XY");
    await press("Line");
    const canvas = editor.querySelector(".cad-editor-sketch-sheet");
    if (!canvas) throw new Error("Missing sketch canvas");
    canvas.getBoundingClientRect = () => new DOMRect(40, 60, 500, 200);
    fireEvent.click(canvas, { clientX: 290, clientY: 160 });
    await editor.updateComplete;
    await type("Length", "10 mm");
    await finish();
    await press("Center arc");
    const path = editor.querySelector(".cad-editor-sketch-sheet");
    if (!path) throw new Error("Missing path canvas");
    path.getBoundingClientRect = () => new DOMRect(40, 60, 500, 200);
    fireEvent.click(path, { clientX: 310, clientY: 140 });
    await editor.updateComplete;
    fireEvent.pointerMove(path, { clientX: 330, clientY: 140 });
    await editor.updateComplete;
    expect(path.querySelector("path[data-preview]")).not.toBeNull();
    fireEvent.click(path, { clientX: 330, clientY: 140 });
    await editor.updateComplete;
    await press("Finish sketch");
    await waitFor(() =>
      expect(design.shown.state.design.steps[0]?.input["segments"]).toEqual([
        { kind: "line", id: "line_1", length: "10 mm", angle: "0 deg", driving: "length" },
        { kind: "arc", id: "segment_2", radius: "10 mm", start: "-90 deg", sweep: "90 deg" },
      ]),
    );
  } finally {
    design.close();
  }
});

test("an exact arc center can be corrected and a pending arc can be canceled without losing its center", async () => {
  const { design, editor, start, press, type, needs } = await mount({ ...EMPTY_DESIGN, units: "in" });
  try {
    await start("XY");
    await press("Center arc");
    await type("Center X", "no_parameter");
    await press("Use center");
    expect(needs.getByRole("alert", { hidden: true })).toBeTruthy();
    expect(needs.getByLabelText("Center X")).toHaveProperty("value", "no_parameter");
    await type("Center X", "0.5");
    await type("Center Y", "-6 mm");
    await press("Use center");
    await type("Radius", "5 mm");
    await type("Sweep", "90");
    expect(editor.querySelector("path[data-preview]")).not.toBeNull();
    await press("Cancel");
    expect(editor.querySelector("path[data-preview]")).toBeNull();
    expect(needs.getByLabelText("Radius")).toHaveProperty("value", "");
    await press("Cancel");
    expect(needs.getByLabelText("Center X")).toBeTruthy();
    fireEvent.keyDown(needs.getByLabelText("Center X"), { key: "Escape" });
    await editor.updateComplete;
    expect(editor.querySelector(".cad-editor-sketch-card")).toBeNull();
    expect(design.shown.state.design.steps).toHaveLength(0);
  } finally {
    design.close();
  }
});

test("a mixed outline accepts exact and pointer lines and rejects a zero length", async () => {
  const { design, editor, start, press, type, finish, needs } = await mount();
  try {
    await start("XY");
    await press("Center arc");
    await press("Use center");
    await type("Radius", "10 mm");
    await type("Sweep", "90 deg");
    await finish();
    await press("Line");
    await type("Length", "0");
    await finish();
    expect(needs.getByRole("alert", { hidden: true })).toBeTruthy();
    expect(editor.querySelector("line[data-segment]")).toBeNull();
    await type("Length", "5");
    await type("Angle", "180");
    await press("Place line");
    const canvas = editor.querySelector(".cad-editor-sketch-sheet");
    if (!canvas) throw new Error("Missing sketch canvas");
    canvas.getBoundingClientRect = () => new DOMRect(40, 60, 500, 200);
    fireEvent.click(canvas, { clientX: 280, clientY: 120 });
    await editor.updateComplete;
    expect(canvas.querySelectorAll("line[data-segment]")).toHaveLength(2);
    await press("Finish sketch");
    await waitFor(() =>
      expect(design.shown.state.design.steps[0]?.input["segments"]).toEqual([
        { kind: "arc", id: "segment_1", radius: "10 mm", start: "0 deg", sweep: "90 deg" },
        { kind: "line", id: "segment_2", length: "5 mm", angle: "180 deg", driving: "both" },
        { kind: "line", id: "segment_3", length: "10 mm", angle: "90 deg" },
      ]),
    );
  } finally {
    design.close();
  }
});

test("a pointer slot previews both rounded ends, refuses a collapsed width, and saves a closed sketch", async () => {
  const { design, editor, start, press, needs } = await mount();
  try {
    await start("XY");
    await press("Slot");
    const canvas = editor.querySelector(".cad-editor-sketch-sheet");
    if (!canvas) throw new Error("Missing slot canvas");
    canvas.getBoundingClientRect = () => new DOMRect(40, 60, 500, 200);
    const pick = async (clientX: number, clientY: number) => {
      fireEvent.click(canvas, { clientX, clientY });
      await editor.updateComplete;
    };
    await pick(290, 160);
    await pick(290, 160);
    expect(needs.getByRole("alert", { hidden: true })).toBeTruthy();
    fireEvent.pointerMove(canvas, { clientX: 330, clientY: 160 });
    await editor.updateComplete;
    expect(canvas.querySelectorAll("line[data-preview]")).toHaveLength(1);
    await pick(330, 160);
    await pick(310, 160);
    expect(needs.getByRole("alert", { hidden: true })).toBeTruthy();
    fireEvent.pointerMove(canvas, { clientX: 310, clientY: 152 });
    await editor.updateComplete;
    expect(canvas.querySelectorAll("path[data-preview]")).toHaveLength(2);
    await pick(310, 152);
    expect(canvas.querySelectorAll("path[data-segment]")).toHaveLength(2);
    expect(canvas.querySelectorAll("line[data-segment]")).toHaveLength(2);
    expect(design.shown.state.design.steps).toHaveLength(0);
    await press("Finish sketch");
    await waitFor(() =>
      expect(design.shown.state.design.steps[0]?.input).toMatchObject({
        shape: "slot",
        plane: "xy",
        x: "0 mm",
        y: "0 mm",
        spacing: "20 mm",
        width: "8 mm",
        angle: "0 deg",
      }),
    );
  } finally {
    design.close();
  }
});

test("exact slot inputs preview, reject zero spacing, and reopen with their own units", {
  timeout: 15_000,
}, async () => {
  const { design, editor, needs, start, press, type, finish } = await mount({ ...EMPTY_DESIGN, units: "in" });
  try {
    await start("XZ");
    await press("Slot");
    await type("Center X", "1");
    await type("Center spacing", "0");
    await type("Width", "0.25");
    await type("Angle", "30");
    await finish();
    expect(needs.getByRole("alert", { hidden: true })).toBeTruthy();
    expect(design.shown.state.design.steps).toHaveLength(0);
    await type("Center spacing", "2");
    expect(needs.getByRole("status", { name: "Overall length", hidden: true })).toHaveProperty("value", "2.25 in");
    await finish();
    expect(editor.querySelectorAll("path[data-segment]")).toHaveLength(2);
    await finish();
    await waitFor(() =>
      expect(design.shown.state.design.steps[0]?.input).toMatchObject({
        shape: "slot",
        plane: "xz",
        x: "1 in",
        spacing: "2 in",
        width: "0.25 in",
        angle: "30 deg",
      }),
    );
    await waitForSketchClose(editor);
    await press("Sketch 1");
    expect(needs.getByLabelText("Width")).toHaveProperty("value", "0.25 in");
    await type("Width", "0.5");
    await finish();
    await waitFor(() => expect(design.shown.state.design.steps[0]?.input["width"]).toBe("0.5 in"));
  } finally {
    design.close();
  }
});

test("a legacy rectangle upgrades only when it saves a round, and undo restores the original sketch", {
  timeout: 15_000,
}, async () => {
  const rectangle = {
    id: "s_legacy",
    type: "sketch",
    version: 1,
    name: "Legacy",
    enabled: true,
    madeBy: "person",
    input: { plane: "xy", x: "0 mm", y: "0 mm", width: "30 mm / 2", height: "10 mm" },
  } as const;
  const { design, editor, needs, press, type, finish } = await mount({ ...EMPTY_DESIGN, steps: [rectangle] });
  try {
    await press("Legacy");
    await press("Round corner");
    fireEvent.change(needs.getByLabelText("Sketch corner"), { target: { value: "front" } });
    await editor.updateComplete;
    await type("Radius", "12 mm");
    await finish();
    expect(needs.getByRole("alert", { hidden: true })).toBeTruthy();
    expect(editor.querySelector("path[data-preview]")).toBeNull();
    await type("Radius", "2 mm");
    expect(editor.querySelector("path[data-preview]")).not.toBeNull();
    fireEvent.keyDown(needs.getByLabelText("Radius"), { key: "Escape" });
    await editor.updateComplete;
    expect(editor.querySelector("path[data-preview]")).toBeNull();
    expect(design.shown.state.design.steps[0]).toEqual(rectangle);
    await press("Round corner");
    fireEvent.change(needs.getByLabelText("Sketch corner"), { target: { value: "front" } });
    await editor.updateComplete;
    await type("Radius", "2 mm");
    await finish();
    expect(editor.querySelector('path[data-segment="round_1"]')).not.toBeNull();
    expect(design.shown.state.design.steps[0]).toEqual(rectangle);
    await finish();
    await waitFor(() =>
      expect(design.shown.state.design.steps[0]).toMatchObject({
        ...rectangle,
        version: 7,
        input: { ...rectangle.input, shape: "rectangle", rounds: [{ after: "front", id: "round_1", radius: "2 mm" }] },
      }),
    );
    await waitForSketchClose(editor);
    await press("Undo");
    await waitFor(() => expect(design.shown.state.design.steps[0]).toEqual(rectangle));
  } finally {
    design.close();
  }
});

test("a round whose source corner disappeared can be removed without replacing the chain", {
  timeout: 15_000,
}, async () => {
  const input = {
    shape: "line",
    plane: "xy",
    x: "0 mm",
    y: "0 mm",
    segments: [
      { id: "first", length: "10 mm", angle: "0 deg" },
      { id: "second", length: "5 mm", angle: "0 deg" },
    ],
  } as const;
  const step = {
    id: "s_chain",
    type: "sketch",
    version: 7,
    name: "Chain",
    enabled: true,
    madeBy: "person",
    input: { ...input, rounds: [{ after: "first", id: "round_1", radius: "2 mm" }] },
  } as const;
  const { design, editor, needs, press } = await mount({ ...EMPTY_DESIGN, steps: [step] });
  try {
    await press("Chain");
    await press("Round corner");
    fireEvent.change(needs.getByLabelText("Sketch corner"), { target: { value: "first" } });
    await editor.updateComplete;
    expect(needs.getByLabelText("Radius")).toHaveProperty("value", "2 mm");
    await press("Remove round");
    expect(editor.querySelectorAll("line[data-segment]")).toHaveLength(2);
    await press("Finish sketch");
    await waitFor(() => expect(design.shown.state.design.steps[0]).toEqual({ ...step, input }));
  } finally {
    design.close();
  }
});

test("a pointed corner reserves the unused closing ID and edits the same round in place", {
  timeout: 15_000,
}, async () => {
  const step = {
    id: "s_outline",
    type: "sketch",
    version: 7,
    name: "Outline",
    enabled: true,
    madeBy: "person",
    input: {
      shape: "line",
      plane: "xy",
      x: "0 mm",
      y: "0 mm",
      close: "round_1",
      segments: [
        { id: "south", length: "20 mm", angle: "0 deg" },
        { id: "east", length: "10 mm", angle: "90 deg" },
        { id: "north", length: "20 mm", angle: "180 deg" },
        { id: "west", length: "10 mm", angle: "270 deg" },
      ],
    },
  } as const;
  const { design, editor, needs, press, type, finish } = await mount({ ...EMPTY_DESIGN, steps: [step] });
  try {
    await press("Outline");
    await press("Round corner");
    const sheet = editor.querySelector(".cad-editor-sketch-sheet");
    const mark = editor.querySelector('[data-round-corner="south"]');
    if (!sheet || !mark) throw new Error("Missing corner marker");
    const box = (sheet.getAttribute("viewBox") ?? "").split(" ").map(Number);
    const left = box[0] ?? 0;
    const top = box[1] ?? 0;
    const side = box[2] ?? 1;
    sheet.getBoundingClientRect = () => new DOMRect(40, 60, 200, 200);
    fireEvent.click(mark, { clientX: 40 + ((20 - left) * 200) / side, clientY: 60 + ((0 - top) * 200) / side });
    await editor.updateComplete;
    await type("Radius", "2");
    await finish();
    expect(editor.querySelector('path[data-segment="round_2"]')).not.toBeNull();
    await press("Round corner");
    fireEvent.change(needs.getByLabelText("Sketch corner"), { target: { value: "south" } });
    await editor.updateComplete;
    await type("Radius", "3");
    await finish();
    await press("Finish sketch");
    await waitFor(() =>
      expect(design.shown.state.design.steps[0]?.input["rounds"]).toEqual([
        { after: "south", id: "round_2", radius: "3 mm" },
      ]),
    );
  } finally {
    design.close();
  }
});

function curveSheet(editor: Element) {
  const canvas = editor.querySelector(".cad-editor-sketch-sheet");
  if (!canvas) throw new Error("Missing sketch canvas");
  // Two pixels are one millimetre, with the origin at 290, 160.
  canvas.getBoundingClientRect = () => new DOMRect(40, 60, 500, 200);
  return canvas;
}

const archFields = [
  ["First handle X", "0"],
  ["First handle Y", "10"],
  ["Second handle X", "10"],
  ["Second handle Y", "10"],
  ["End X", "10"],
  ["End Y", "0"],
] as const;

test("four picks place a curve with its handles shown, and a line closes it without making a body", async () => {
  const { design, editor, start, press, needs } = await mount();
  try {
    await start("XY");
    await press("Bézier curve");
    const pick = async (clientX: number, clientY: number) => {
      fireEvent.click(curveSheet(editor), { clientX, clientY });
      await editor.updateComplete;
    };
    await pick(290, 160);
    await pick(290, 140);
    expect(needs.getByLabelText("First handle Y")).toHaveProperty("value", "10 mm");
    expect(editor.querySelector("[data-segment]")).toBeNull();
    fireEvent.pointerMove(curveSheet(editor), { clientX: 310, clientY: 140 });
    await editor.updateComplete;
    expect(editor.querySelector("path[data-preview]")?.getAttribute("d")).toBe("M 0 0 C 0 -10 10 -10 10 -10");
    expect(editor.querySelectorAll("[data-handle]")).toHaveLength(2);
    await pick(310, 140);
    expect(needs.getByLabelText("Second handle X")).toHaveProperty("value", "10 mm");
    await pick(310, 160);
    expect(editor.querySelector('path[data-segment="segment_1"]')?.getAttribute("d")).toBe("M 0 0 C 0 -10 10 -10 10 0");
    expect(needs.getByLabelText("First handle X")).toHaveProperty("value", "");
    expect(design.shown.state.design.steps).toHaveLength(0);
    await press("Close with a line");
    await press("Finish sketch");
    await waitFor(() =>
      expect(design.shown.state.design.steps[0]).toMatchObject({
        type: "sketch",
        version: 15,
        input: {
          shape: "path",
          plane: "xy",
          x: "0 mm",
          y: "0 mm",
          close: "segment_2",
          segments: [
            {
              kind: "bezier",
              id: "segment_1",
              startHandleX: "0 mm",
              startHandleY: "10 mm",
              endHandleX: "10 mm",
              endHandleY: "10 mm",
              endX: "10 mm",
              endY: "0 mm",
            },
          ],
        },
      }),
    );
    expect(design.shown.state.design.bodies).toHaveLength(0);
  } finally {
    design.close();
  }
});

test("exact handles place a curve, refuse an end at its start, and reopen to edit the same curve", {
  timeout: 15_000,
}, async () => {
  const { design, editor, start, press, type, finish, needs } = await mount({ ...EMPTY_DESIGN, units: "in" });
  try {
    await start("XY");
    await press("Bézier curve");
    await type("Start X", "1");
    await type("Start Y", "2 mm");
    await press("Use start");
    await finish();
    expect(needs.getByRole("alert", { hidden: true })).toBeTruthy();
    const entered = { ...Object.fromEntries(archFields), "First handle X": "1", "End X": "1", "End Y": "2 mm" };
    for (const [name, value] of Object.entries(entered)) await type(name, value);
    expect(editor.querySelector("path[data-preview]")).toBeNull();
    await press("Place curve");
    expect(needs.getByRole("alert", { hidden: true })).toBeTruthy();
    expect(editor.querySelector("[data-segment]")).toBeNull();
    await type("End X", "10");
    expect(editor.querySelector("path[data-preview]")).not.toBeNull();
    await press("Place curve");
    expect(editor.querySelector('path[data-segment="segment_1"]')).not.toBeNull();
    await press("Close with a line");
    await press("Finish sketch");
    const curve = {
      kind: "bezier",
      id: "segment_1",
      startHandleX: "1 in",
      startHandleY: "10 in",
      endHandleX: "10 in",
      endHandleY: "10 in",
      endX: "10 in",
      endY: "2 mm",
    };
    await waitFor(() =>
      expect(design.shown.state.design.steps[0]?.input).toEqual({
        shape: "path",
        plane: "xy",
        x: "1 in",
        y: "2 mm",
        close: "segment_2",
        segments: [curve],
      }),
    );
    await waitForSketchClose(editor);
    await press("Sketch 1");
    await press("Edit curve 1");
    expect(needs.getByLabelText("Second handle Y")).toHaveProperty("value", "10 in");
    expect(needs.getByLabelText("Start X")).toHaveProperty("value", "1 in");
    expect(editor.querySelectorAll("[data-handle]")).toHaveLength(2);
    await press("Cancel");
    expect(editor.querySelectorAll("[data-handle]")).toHaveLength(0);
    await press("Edit curve 1");
    await type("Start X", "0.5");
    await type("Second handle Y", "12");
    await press("Update curve");
    await press("Finish sketch");
    await waitFor(() =>
      expect(design.shown.state.design.steps[0]?.input).toMatchObject({
        x: "0.5 in",
        segments: [{ ...curve, endHandleY: "12 in" }],
      }),
    );
  } finally {
    design.close();
  }
});

test("a looping curve stays an open sketch, cannot be closed, and closes after its handles are repaired", async () => {
  const { design, editor, start, press, type, needs } = await mount();
  try {
    await start("XY");
    await press("Bézier curve");
    await press("Use start");
    const loop = { ...Object.fromEntries(archFields), "First handle X": "15", "Second handle X": "-5" };
    for (const [name, value] of Object.entries(loop)) await type(name, value);
    await press("Place curve");
    expect(editor.querySelector("[data-outline]")?.getAttribute("data-outline")).toBe("open");
    await press("Close with a line");
    expect(needs.getByRole("alert", { hidden: true })).toBeTruthy();
    expect(editor.querySelectorAll("[data-segment]")).toHaveLength(1);
    await press("Edit curve 1");
    for (const [name, value] of archFields) await type(name, value);
    await press("Update curve");
    await press("Close with a line");
    expect(editor.querySelectorAll("[data-segment]")).toHaveLength(2);
    expect(needs.queryByRole("alert", { hidden: true })).toBeNull();
    expect(design.shown.state.design.steps).toHaveLength(0);
  } finally {
    design.close();
  }
});

test("an earlier line path continues with a curve, upgrades when saved, and undo restores it", {
  timeout: 15_000,
}, async () => {
  const lead = { kind: "line", id: "lead", length: "10 mm", angle: "0 deg" } as const;
  const old = {
    id: "s_early",
    type: "sketch",
    version: 5,
    name: "Old",
    enabled: true,
    madeBy: "person",
    input: { shape: "path", plane: "xy", x: "0 mm", y: "0 mm", segments: [lead] },
  } as const;
  const { design, editor, press, type } = await mount({ ...EMPTY_DESIGN, steps: [old] });
  try {
    await press("Old");
    await press("Line");
    await press("Bézier curve");
    const turn = {
      ...Object.fromEntries(archFields),
      "First handle X": "20",
      "First handle Y": "0",
      "End X": "0",
      "End Y": "10",
    };
    for (const [name, value] of Object.entries(turn)) await type(name, value);
    await press("Place curve");
    expect(editor.querySelector('path[data-segment="segment_2"]')).not.toBeNull();
    await press("Finish sketch");
    await waitFor(() =>
      expect(design.shown.state.design.steps[0]).toMatchObject({
        id: "s_early",
        version: 9,
        input: { segments: [lead, { kind: "bezier", id: "segment_2", startHandleX: "20 mm", endY: "10 mm" }] },
      }),
    );
    await waitForSketchClose(editor);
    await press("Undo");
    await waitFor(() => expect(design.shown.state.design.steps[0]).toEqual(old));
  } finally {
    design.close();
  }
});

test("a new line chain switches to the curve tool and keeps its line and its shared end", async () => {
  const { design, editor, start, press, type, finish } = await mount();
  try {
    await start("XY");
    await press("Line");
    fireEvent.click(curveSheet(editor), { clientX: 290, clientY: 160 });
    await editor.updateComplete;
    await type("Length", "10 mm");
    await finish();
    await press("Bézier curve");
    expect(document.activeElement?.id).toBe("cad-path-startHandleX");
    for (const [name, value] of archFields) await type(name, value);
    await type("End X", "0");
    await type("End Y", "10");
    await press("Place curve");
    expect(editor.querySelector('path[data-segment="segment_2"]')?.getAttribute("d")).toBe(
      "M 10 0 C 0 -10 10 -10 0 -10",
    );
    await press("Finish sketch");
    await waitFor(() =>
      expect(design.shown.state.design.steps[0]?.input["segments"]).toMatchObject([
        { kind: "line", id: "line_1", length: "10 mm", angle: "0 deg" },
        { kind: "bezier", id: "segment_2", endX: "0 mm", endY: "10 mm" },
      ]),
    );
  } finally {
    design.close();
  }
});
