import { afterEach, expect, test } from "bun:test";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import { OtherEngine } from "../../../build/__tests__/steps";
import { EMPTY_DESIGN, type Parameter } from "../../../design/design";
import { LocalWorker } from "../../../open/__tests__/workers";
import { OpenDesign } from "../../../open/open-design";
import { element } from "../editor";

customElements.get("cad-editor") ?? customElements.define("cad-editor", element);
afterEach(() => document.body.replaceChildren());

const sizes: readonly Parameter[] = [
  { id: "p_span", name: "span", kind: "length", value: "24 mm * 2", note: "" },
  { id: "p_tilt", name: "tilt", kind: "angle", value: "30 deg", note: "" },
  { id: "p_ratio", name: "ratio", kind: "number", value: "1.5", note: "" },
  { id: "p_drop", name: "drop", kind: "length", value: "-2 mm", note: "" },
];

async function start(parameters = sizes) {
  const design = new OpenDesign(
    "Cover",
    { ...EMPTY_DESIGN, parameters },
    {},
    () => new LocalWorker({ start: async () => new OtherEngine() }),
  );
  const editor = Object.assign(new element(), { design });
  document.body.append(editor);
  await design.opened;
  await waitFor(() => expect(design.shown.isBuilding).toBe(false));
  const view = within(editor);
  const button = (name: string) => view.getByRole("button", { name, hidden: true });
  const field = (label: string) => view.getByLabelText(label);
  const press = async (name: string) => {
    fireEvent.click(button(name));
    await editor.updateComplete;
  };
  const type = async (name: string, value: string) => {
    fireEvent.input(field(name), { target: { value } });
    await editor.updateComplete;
  };
  const back = async (control: HTMLElement) => {
    fireEvent.keyDown(control, { key: "Escape" });
    await editor.updateComplete;
  };
  const submit = async () => {
    fireEvent.submit(view.getByRole("form", { name: "Dimensions", hidden: true }));
    await editor.updateComplete;
  };
  await press("Sketch");
  await press("Start sketch");
  return { design, editor, view, press, button, type, field, submit, back };
}

test("linking a named length changes only the chosen dimension and follows a later parameter edit", async () => {
  const { design, press, button, type, field, submit, view } = await start();
  try {
    await type("Width", "14");
    await type("Height", "8");
    await press("Anchor to origin");
    await press("Dimension");
    await submit();
    await press("Link named size");
    expect(button("tilt · angle")).toHaveProperty("disabled", true);
    expect(button("ratio · unitless")).toHaveProperty("disabled", true);
    expect(button("drop · -2 mm")).toHaveProperty("disabled", true);
    await press("span · 48 mm");
    expect(field("Width")).toHaveProperty("value", "span");
    const canvas = () => view.getByRole("img", { name: "XY sketch canvas", hidden: true });
    expect(within(canvas()).getByText("span · 48 mm").getAttribute("data-dimension")).toBe("width");
    await submit();
    expect(field("Corner X")).toHaveProperty("disabled", true);
    expect(design.shown.canUndo).toBe(false);
    await press("Finish sketch");
    await waitFor(() =>
      expect(design.shown.state.design.steps[0]?.input).toMatchObject({
        width: "span",
        height: "8 mm",
        anchor: "origin",
        driving: "both",
      }),
    );
    await design.run({ type: "parameter.change", parameter: "p_span", value: "56 mm" });
    await waitFor(() => expect(design.shown.isBuilding).toBe(false));
    await press("Sketch 1");
    expect(within(canvas()).getByText("span · 56 mm").getAttribute("data-dimension")).toBe("width");
    await press("Dimension");
    expect(button("Edit width · 56 mm")).toHaveProperty("disabled", false);
    await submit();
    expect(field("Width")).toHaveProperty("value", "span");
  } finally {
    design.close();
  }
});

test("a canvas pick follows a list choice, and Escape backs out of each preview without resizing", async () => {
  const { design, editor, view, press, type, field, back, submit, button } = await start();
  try {
    await type("Width", "20");
    await type("Height", "8");
    await press("Dimension");
    const canvas = view.getByRole("img", { name: "XY sketch canvas", hidden: true });
    canvas.getBoundingClientRect = () => new DOMRect(0, 0, 600, 500);
    fireEvent.change(field("Geometry"), { target: { value: "Top edge" } });
    await editor.updateComplete;
    expect(field("Geometry")).toHaveProperty("value", "Top edge");
    fireEvent.click(canvas, { clientX: 400, clientY: 230 });
    await editor.updateComplete;
    expect(field("Geometry")).toHaveProperty("value", "Right edge");
    fireEvent.click(canvas, { clientX: 95, clientY: 90 });
    await editor.updateComplete;
    expect(field("Geometry")).toHaveProperty("value", "Right edge");
    await submit();
    await type("Height", "16");
    await press("Link named size");
    await back(button("span · 48 mm"));
    expect(field("Height")).toHaveProperty("value", "16");
    await back(field("Height"));
    expect(button("Edit height · 8 mm")).toHaveProperty("disabled", false);
    await back(field("Geometry"));
    expect(field("Height")).toHaveProperty("value", "8");
    expect(design.shown.canUndo).toBe(false);
  } finally {
    design.close();
  }
});

test("a long linked height is abbreviated on the sheet only, never in the saved formula", async () => {
  const name = "ClearanceAroundCase";
  const { design, press, type, field, view } = await start([
    { id: "p_case", name, kind: "length", value: "2 cm", note: "" },
  ]);
  try {
    await type("Width", "10");
    await type("Height", name);
    const canvas = view.getByRole("img", { name: "XY sketch canvas", hidden: true });
    expect(within(canvas).getByText("ClearanceAr… · 20 mm").getAttribute("data-dimension")).toBe("height");
    expect(field("Height")).toHaveProperty("value", name);
    await press("Finish sketch");
    await waitFor(() => expect(design.shown.state.design.steps[0]?.input["height"]).toBe(name));
  } finally {
    design.close();
  }
});

test("a wrong-unit circle edit keeps the draft and accepts a corrected diameter without named sizes", async () => {
  const { design, press, type, field, button, submit, view } = await start([]);
  try {
    await press("Circle");
    await type("Diameter", "20");
    await press("Place circle");
    await press("Dimension");
    await submit();
    expect(button("Link named size")).toHaveProperty("disabled", true);
    await type("Diameter", "9 deg");
    await submit();
    expect(field("Diameter").getAttribute("aria-invalid")).toBe("true");
    expect(view.getByRole("alert", { hidden: true }).getAttribute("data-error")).toBe("invalid-dimension");
    await type("Diameter", "2 cm / 2");
    expect(view.queryByRole("alert", { hidden: true })).toBeNull();
    await submit();
    expect(field("Diameter")).toHaveProperty("value", "2 cm / 2");
    await press("Finish sketch");
    await waitFor(() => expect(design.shown.state.design.steps[0]?.input["diameter"]).toBe("2 cm / 2"));
  } finally {
    design.close();
  }
});

test("a center arc takes a linked radius without changing its angles or center", async () => {
  const { design, press, type, submit } = await start();
  try {
    await press("Center arc");
    await type("Center X", "4");
    await type("Center Y", "2");
    await press("Use center");
    await type("Radius", "12");
    await type("Start angle", "90");
    await type("Sweep", "-180");
    await press("Place arc");
    await press("Dimension");
    await submit();
    await press("Link named size");
    await press("span · 48 mm");
    await submit();
    await press("Finish sketch");
    await waitFor(() =>
      expect(design.shown.state.design.steps[0]?.input).toMatchObject({
        x: "4 mm",
        y: "2 mm",
        segments: [{ id: "segment_1", kind: "arc", radius: "span", start: "90 deg", sweep: "-180 deg" }],
      }),
    );
  } finally {
    design.close();
  }
});
