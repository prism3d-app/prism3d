import { afterEach, expect, test } from "bun:test";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import { OtherEngine } from "../../../build/__tests__/steps";
import { EMPTY_DESIGN } from "../../../design/design";
import { LocalWorker } from "../../../open/__tests__/workers";
import { OpenDesign } from "../../../open/open-design";
import { element } from "../editor";
import { lineSizes, suggestion } from "../line-constraints";

customElements.get("cad-editor") ?? customElements.define("cad-editor", element);
afterEach(() => document.body.replaceChildren());

test("pointer sizes stay free and a typed angle does not turn a measured length into a dimension", () => {
  expect(lineSizes({}, "in", [1, 0], [1, 12])).toEqual({ length: "12 mm", angle: "90 deg" });
  expect(lineSizes({ angle: "-90" }, "in", [1, 0], [1, -12])).toEqual({
    length: "12 mm",
    angle: "-90 deg",
    driving: "angle",
  });
  expect(lineSizes({ length: "2", angle: " " }, "in", [0, 0])).toEqual({
    length: "2 in",
    angle: "0 deg",
    driving: "length",
  });
});

test("directions outside the suggestion window do not acquire an axis", () => {
  const line = { kind: "line", item: "edge", from: [0, 0] } as const;
  expect(suggestion({ ...line, to: [100, 9] })).toBeUndefined();
  expect(suggestion({ ...line, to: [100, 8] })).toEqual({ axis: "horizontal", angle: "0 deg" });
  expect(suggestion({ ...line, to: [8, -100] })).toEqual({ axis: "vertical", angle: "-90 deg" });
  expect(suggestion({ ...line, to: [9, -100] })).toBeUndefined();
});

async function start() {
  const design = new OpenDesign(
    "Bracket",
    { ...EMPTY_DESIGN, parameters: [{ id: "p_span", name: "span", kind: "length", value: "22 mm", note: "" }] },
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
  const toggle = async () => {
    fireEvent.click(view.getByRole("switch", { name: "Suggest constraints", hidden: true }));
    await editor.updateComplete;
  };
  await press("Sketch");
  await press("Start sketch");
  await press("Line");
  fireEvent.keyDown(view.getByRole("application", { hidden: true }), { key: "Enter" });
  await editor.updateComplete;
  const sheet = () => view.getByRole("img", { name: "XY sketch canvas", hidden: true });
  const hover = async (x: number, y: number) => {
    const canvas = sheet();
    canvas.getBoundingClientRect = () => new DOMRect(0, 0, 600, 500);
    fireEvent.pointerMove(canvas, { clientX: 300 + 5 * x, clientY: 250 - 5 * y });
    await editor.updateComplete;
  };
  const saved = () => design.shown.state.design.steps[0]?.input["segments"];
  return { design, view, button, press, type, toggle, hover, sheet, editor, saved };
}

test("switching suggestions off keeps the typed length and plain placement keeps the angle free", async () => {
  const { design, press, type, toggle, view, saved } = await start();
  try {
    await type("Length", "span");
    await toggle();
    expect(view.queryByRole("button", { name: "Accept Horizontal and place", hidden: true })).toBeNull();
    expect(view.getByLabelText("Length")).toHaveProperty("value", "span");
    await press("Place line");
    await press("Finish sketch");
    await waitFor(() => expect(saved()).toEqual([{ id: "line_1", length: "span", angle: "0 deg", driving: "length" }]));
  } finally {
    design.close();
  }
});

test("an explicit horizontal relation preserves a leftward pick and is removable after reopening", async () => {
  const { design, press, type, hover, saved, view, sheet, editor } = await start();
  try {
    await type("Length", "span");
    await hover(-18, 1);
    fireEvent.pointerLeave(sheet());
    await editor.updateComplete;
    await press("Accept Horizontal and place");
    expect(design.shown.canUndo).toBe(false);
    await press("Finish sketch");
    const line = { id: "line_1", length: "span", angle: "180 deg", driving: "length" };
    await waitFor(() => expect(saved()).toEqual([{ ...line, axis: "horizontal" }]));
    await waitFor(() => expect(view.queryByRole("form", { name: "Line", hidden: true }) === null).toBe(true));
    await press("Sketch 1");
    await press("Remove Horizontal from line 1");
    await press("Finish sketch");
    await waitFor(() => expect(saved()).toEqual([line]));
    design.undo();
    await waitFor(() => expect(saved()).toEqual([{ ...line, axis: "horizontal" }]));
  } finally {
    design.close();
  }
});

test("Shift-click uses the clicked direction, not the previous hover suggestion", async () => {
  const { design, hover, sheet, editor, saved, press } = await start();
  try {
    await hover(-20, 1);
    fireEvent.click(sheet(), { clientX: 300, clientY: 150, shiftKey: true });
    await editor.updateComplete;
    await press("Finish sketch");
    await waitFor(() =>
      expect(saved()).toEqual([{ id: "line_1", length: "20 mm", angle: "90 deg", axis: "vertical" }]),
    );
  } finally {
    design.close();
  }
});

test("a typed angle conflicts with a suggested axis without replacing the angle formula", async () => {
  const { design, press, type, view, saved } = await start();
  try {
    await type("Length", "12");
    await type("Angle", "90 deg + 2 deg");
    await press("Accept Vertical and place");
    const alert = view.getByRole("alert", { hidden: true });
    expect(alert.getAttribute("data-conflict")).toBe("vertical");
    expect(view.getByLabelText("Angle")).toHaveProperty("value", "90 deg + 2 deg");
    expect(saved()).toBeUndefined();
    await press("Place line");
    await press("Finish sketch");
    await waitFor(() =>
      expect(saved()).toEqual([{ id: "line_1", length: "12 mm", angle: "90 deg + 2 deg", driving: "both" }]),
    );
  } finally {
    design.close();
  }
});

test("the same suggestions work on a mixed path, including a downward line with no typed length", async () => {
  const { design, press, type, hover, toggle, view, saved, sheet, editor } = await start();
  try {
    await type("Length", "12");
    await press("Accept Horizontal and place");
    await press("Center arc");
    await type("Radius", "4");
    await type("Sweep", "90");
    await press("Place arc");
    await press("Line");
    await hover(8, -8);
    fireEvent.pointerLeave(sheet());
    await editor.updateComplete;
    await toggle();
    expect(view.queryByRole("button", { name: "Accept Vertical and place", hidden: true })).toBeNull();
    await toggle();
    await press("Accept Vertical and place");
    await press("Remove Horizontal from line 1");
    await press("Finish sketch");
    await waitFor(() =>
      expect(saved()).toEqual([
        { kind: "line", id: "line_1", length: "12 mm", angle: "0 deg", driving: "length" },
        { kind: "arc", id: "segment_2", radius: "4 mm", start: "0 deg", sweep: "90 deg" },
        { kind: "line", id: "segment_3", length: "12 mm", angle: "-90 deg", axis: "vertical" },
      ]),
    );
  } finally {
    design.close();
  }
});
