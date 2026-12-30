import { afterEach, expect, spyOn, test } from "bun:test";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import { OtherEngine } from "../../../build/__tests__/steps";
import { EMPTY_DESIGN } from "../../../design/design";
import { LocalWorker } from "../../../open/__tests__/workers";
import { OpenDesign } from "../../../open/open-design";
import { element } from "../editor";
import { editedSize } from "../rectangle-draft";

customElements.get("cad-editor") ?? customElements.define("cad-editor", element);
afterEach(() => document.body.replaceChildren());

async function rectangle() {
  const design = new OpenDesign(
    "Cover",
    { ...EMPTY_DESIGN, parameters: [{ id: "p_span", name: "span", kind: "length", value: "12 mm", note: "" }] },
    {},
    () => new LocalWorker({ start: async () => new OtherEngine() }),
  );
  const editor = Object.assign(new element(), { design });
  document.body.append(editor);
  await design.opened;
  await waitFor(() => expect(design.shown.isBuilding).toBe(false));
  const view = within(editor);
  const button = (name: string) => view.getByRole("button", { name, hidden: true });
  const press = async (name: string) => {
    fireEvent.click(button(name));
    await editor.updateComplete;
  };
  const type = async (name: string, value: string) => {
    fireEvent.input(view.getByLabelText(name), { target: { value } });
    await editor.updateComplete;
  };
  await press("Sketch");
  await press("Start sketch");
  const canvas = view.getByRole("img", { name: "XY sketch canvas", hidden: true });
  canvas.getBoundingClientRect = () => new DOMRect(0, 0, 600, 500);
  const pick = async (clientX: number, clientY: number) => {
    fireEvent.click(canvas, { clientX, clientY });
    await editor.updateComplete;
  };
  const saved = () => design.shown.state.design.steps[0]?.input;
  return { design, editor, view, canvas, type, press, pick, saved };
}

test("clearing a typed dimension releases only that axis for pointer sizing", () => {
  const input = { shape: "rectangle", plane: "xy", x: "0", y: "0", width: "8", height: "5", driving: "both" } as const;
  const released = editedSize(input, "height", "");
  expect(released).toEqual({ ...input, height: "", driving: "width" });
  expect(editedSize(released, "width", "")).toEqual({
    shape: "rectangle",
    plane: "xy",
    x: "0",
    y: "0",
    width: "",
    height: "",
  });
});

test("drag previews are reversible and moving a corner never rewrites a named dimension", async () => {
  const { design, editor, view, canvas, type, press, saved } = await rectangle();
  try {
    await type("Width", "span");
    await type("Height", "8");
    const x = view.getByLabelText("Corner X");
    const y = view.getByLabelText("Corner Y");
    const point = { pointerId: 4, isPrimary: true, button: 0, clientX: 320, clientY: 230 };
    const capture = spyOn(canvas, "setPointerCapture").mockImplementation(() => undefined);
    try {
      fireEvent.pointerDown(canvas, point);
      fireEvent.pointerMove(canvas, { ...point, clientX: 370 });
      await editor.updateComplete;
      expect(x).toHaveProperty("value", "10 mm");
      fireEvent.pointerCancel(canvas, point);
      await editor.updateComplete;
      expect(x).toHaveProperty("value", "0");
      fireEvent.pointerDown(canvas, point);
      fireEvent.pointerMove(canvas, { ...point, clientY: 215 });
      await editor.updateComplete;
      expect(y).toHaveProperty("value", "3 mm");
      fireEvent.pointerUp(canvas, { ...point, clientX: 295, clientY: 205 });
      await editor.updateComplete;
    } finally {
      capture.mockRestore();
    }
    expect(saved()).toBeUndefined();
    await press("Finish sketch");
    await waitFor(() =>
      expect(saved()).toMatchObject({ x: "-5 mm", y: "5 mm", width: "span", height: "8 mm", driving: "both" }),
    );
  } finally {
    design.close();
  }
});

test("Escape discards just the pending rectangle placement, including dimensions entered after the first pick", async () => {
  const { design, editor, pick, view, type } = await rectangle();
  try {
    await type("Width", "span");
    await pick(340, 220);
    await type("Height", "8");
    fireEvent.keyDown(view.getByLabelText("Height"), { key: "Escape" });
    await editor.updateComplete;
    expect(view.getByLabelText("Width")).toHaveProperty("value", "span");
    expect(view.getByLabelText("Height")).toHaveProperty("value", "");
    expect(view.getByLabelText("Corner X")).toHaveProperty("value", "0");
    expect(design.shown.canUndo).toBe(false);
  } finally {
    design.close();
  }
});

test("a linked corner cannot be replaced by a stray click or anchor", async () => {
  const { design, view, pick, type, press, saved } = await rectangle();
  try {
    await type("Corner Y", "span / 2");
    await type("Width", "20");
    await type("Height", "10");
    await pick(300, 250);
    expect(view.queryByRole("button", { name: "Anchor to origin", hidden: true })).toBeNull();
    await press("Finish sketch");
    await waitFor(() => expect(saved()?.["y"]).toBe("span / 2"));
  } finally {
    design.close();
  }
});

test("anchoring a picked rectangle fixes only its location until both dimensions are driven", async () => {
  const { design, view, type, pick, press } = await rectangle();
  try {
    await pick(300, 250);
    await pick(400, 200);
    const form = view.getByRole("form", { name: "Rectangle", hidden: true });
    expect(form.getAttribute("data-definition")).toBe("free");
    await press("Anchor to origin");
    expect(form.getAttribute("data-definition")).toBe("resize");
    await type("Width", "span");
    expect(form.getAttribute("data-definition")).toBe("resize");
    await type("Height", "10");
    expect(form.getAttribute("data-definition")).toBe("defined");
    await press("Remove anchor");
    expect(form.getAttribute("data-definition")).toBe("translate");
    expect(design.shown.canUndo).toBe(false);
  } finally {
    design.close();
  }
});

test("placing the hovered outline by keyboard uses the preview's quadrant and the typed height", async () => {
  const { design, canvas, editor, pick, type, press, saved } = await rectangle();
  try {
    await pick(350, 200);
    await type("Height", "span");
    fireEvent.pointerMove(canvas, { clientX: 300, clientY: 220 });
    await editor.updateComplete;
    await press("Place rectangle");
    await press("Finish sketch");
    await waitFor(() =>
      expect(saved()).toMatchObject({ x: "0 mm", y: "-2 mm", width: "10 mm", height: "span", driving: "height" }),
    );
  } finally {
    design.close();
  }
});

test("a typed width overrides the second pick to the left without fixing the picked height", async () => {
  const { design, pick, type, press, saved } = await rectangle();
  try {
    await pick(350, 200);
    await type("Width", "span * 2");
    await pick(300, 225);
    await press("Finish sketch");
    await waitFor(() =>
      expect(saved()).toEqual({
        shape: "rectangle",
        plane: "xy",
        x: "-14 mm",
        y: "5 mm",
        width: "span * 2",
        height: "5 mm",
        driving: "width",
      }),
    );
  } finally {
    design.close();
  }
});

test("picking a corner keeps the typed height, but never substitutes a pointer value for a broken formula", async () => {
  const { design, pick, type, view, press, saved } = await rectangle();
  try {
    await type("Height", "missing");
    await pick(300, 250);
    await pick(390, 190);
    expect(view.getByRole("alert", { hidden: true })).not.toBeNull();
    expect(view.getByLabelText("Height")).toHaveProperty("value", "missing");
    await type("Height", "8");
    await pick(390, 190);
    await press("Finish sketch");
    await waitFor(() => expect(saved()).toMatchObject({ driving: "height", height: "8 mm", width: "18 mm" }));
  } finally {
    design.close();
  }
});

test("placement keeps both dimensions free to translate until the corner is explicitly anchored", {
  timeout: 15_000,
}, async () => {
  const { design, type, press, view, pick, saved } = await rectangle();
  try {
    await pick(335, 230);
    await type("Height", "28");
    await type("Width", "span");
    await press("Place rectangle");
    expect(saved()).toBeUndefined();
    await press("Anchor to origin");
    expect(view.getByLabelText("Corner X")).toHaveProperty("disabled", true);
    await pick(340, 220);
    await type("Height", "32");
    await press("Finish sketch");
    await waitFor(() =>
      expect(saved()).toMatchObject({
        x: "0 mm",
        y: "0 mm",
        anchor: "origin",
        driving: "both",
        width: "span",
        height: "32 mm",
      }),
    );
    await waitFor(() => expect(design.shown.isBuilding).toBe(false));
    await press("Sketch 1");
    expect(view.getByLabelText("Corner Y")).toHaveProperty("disabled", true);
    await press("Remove anchor");
    await type("Corner Y", "3");
    await press("Finish sketch");
    await waitFor(() => expect(saved()?.["y"]).toBe("3 mm"));
    expect(saved()?.["anchor"]).toBeUndefined();
    expect(saved()?.["driving"]).toBe("both");
  } finally {
    design.close();
  }
});
