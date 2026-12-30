import { afterEach, expect, test } from "bun:test";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import { OtherEngine } from "../../../build/__tests__/steps";
import { EMPTY_DESIGN } from "../../../design/design";
import { LocalWorker } from "../../../open/__tests__/workers";
import { OpenDesign } from "../../../open/open-design";
import { element } from "../editor";

customElements.get("cad-editor") ?? customElements.define("cad-editor", element);
afterEach(() => document.body.replaceChildren());

async function start(design: OpenDesign) {
  const editor = Object.assign(new element(), { design });
  document.body.append(editor);
  await design.opened;
  await waitFor(() => expect(design.shown.isBuilding).toBe(false));
  const view = within(editor);
  const press = async (name: string) => {
    fireEvent.click(view.getByRole("button", { name, hidden: true }));
    await editor.updateComplete;
  };
  const submit = async () => {
    fireEvent.submit(view.getByRole("form", { name: "Dimensions", hidden: true }));
    await editor.updateComplete;
  };
  await press("Sketch");
  await press("Start sketch");
  await press("Line");
  fireEvent.keyDown(view.getByRole("application", { hidden: true }), { key: "Enter" });
  await editor.updateComplete;
  const canvas = view.getByRole("img", { name: "XY sketch canvas", hidden: true });
  canvas.getBoundingClientRect = () => new DOMRect(0, 0, 600, 500);
  fireEvent.click(canvas, { clientX: 400, clientY: 250, shiftKey: true });
  await editor.updateComplete;
  fireEvent.click(canvas, { clientX: 400, clientY: 190, shiftKey: true });
  await editor.updateComplete;
  // A suggested horizontal continuation stays on the sheet when the pointer leaves for Dimension.
  fireEvent.pointerMove(canvas, { clientX: 500, clientY: 190 });
  await editor.updateComplete;
  fireEvent.pointerLeave(canvas);
  await editor.updateComplete;
  return { editor, view, press, submit };
}

test("a refused length can be linked instead, then reopens on the same axis after a parameter change", async () => {
  const design = new OpenDesign(
    "Bracket",
    { ...EMPTY_DESIGN, parameters: [{ id: "p_span", name: "span", kind: "length", value: "22 mm", note: "" }] },
    {},
    () => new LocalWorker({ start: async () => new OtherEngine() }),
  );
  try {
    const { editor, view, press, submit } = await start(design);
    const chooseRise = async () => {
      await press("Dimension");
      fireEvent.change(view.getByLabelText("Geometry"), { target: { value: "Line 2" } });
      await editor.updateComplete;
    };
    await chooseRise();
    await submit();
    const length = () => view.getByLabelText("Length");
    expect(length()).toHaveProperty("value", "12 mm");
    fireEvent.input(length(), { target: { value: "0" } });
    await editor.updateComplete;
    await submit();
    expect(length().getAttribute("aria-invalid")).toBe("true");
    await press("Link named size");
    await press("span · 22 mm");
    await submit();
    expect(design.shown.canUndo).toBe(false);
    await press("Finish sketch");
    await waitFor(() =>
      expect(design.shown.state.design.steps[0]?.input["segments"]).toEqual([
        { id: "line_1", length: "20 mm", angle: "0 deg", axis: "horizontal" },
        { id: "line_2", length: "span", angle: "90 deg", axis: "vertical", driving: "length" },
      ]),
    );
    await design.run({ type: "parameter.change", parameter: "p_span", value: "30 mm" });
    await waitFor(() => expect(design.shown.isBuilding).toBe(false));
    await press("Sketch 1");
    await chooseRise();
    expect(view.getByRole("button", { name: "Edit length · 30 mm", hidden: true })).toHaveProperty("disabled", false);
    await submit();
    expect(length()).toHaveProperty("value", "span");
  } finally {
    design.close();
  }
});
