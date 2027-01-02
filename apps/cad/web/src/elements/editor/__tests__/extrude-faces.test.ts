import { afterEach, expect, test } from "bun:test";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import { EMPTY_DESIGN, type Step } from "../../../design/design";
import { engine } from "../../../engine/__tests__/model";
import { LocalWorker } from "../../../open/__tests__/workers";
import { OpenDesign } from "../../../open/open-design";
import { element } from "../editor";

customElements.get("cad-editor") ?? customElements.define("cad-editor", element);
afterEach(() => document.body.replaceChildren());

const sketch: Step = {
  id: "s_base",
  name: "Profile",
  type: "sketch",
  version: 2,
  enabled: true,
  madeBy: "person",
  input: { plane: "xy", shape: "rectangle", x: "0 mm", y: "0 mm", width: "12 mm", height: "10 mm" },
};
const solid: Step = {
  ...sketch,
  id: "s_plate",
  name: "Stock",
  type: "extrude",
  version: 1,
  input: { profile: { kind: "step", step: sketch.id }, distance: "20 mm" },
};
const outside: Step = {
  ...sketch,
  id: "s_outside",
  name: "Outside",
  input: { ...sketch.input, x: "40 mm" },
};

test("selects a named plane under Bodies, refuses a bad end, saves the depth-free step and reopens", async () => {
  const open = new OpenDesign(
    "Mount",
    { ...EMPTY_DESIGN, steps: [sketch, solid, outside] },
    {},
    () => new LocalWorker({ start: async () => engine }),
  );
  try {
    const editor = Object.assign(new element(), { design: open });
    document.body.append(editor);
    await open.opened;
    await waitFor(() => expect(open.shown.isBuilding).toBe(false));
    const ui = within(editor);
    const click = async (name: string) => {
      const button = await ui.findByRole("button", { name });
      await waitFor(() => expect(button.hasAttribute("disabled")).toBe(false));
      fireEvent.click(button);
      await editor.updateComplete;
    };
    await click("Extrude");
    await click("Outside · Rectangle");
    await click("Up to face");
    await ui.findByRole("region", { name: "Choose the end face" });
    const tree = within(ui.getByRole("complementary", { name: "Steps" }));
    const summary = tree.getByRole("heading", { name: "Bodies" }).closest("details");
    if (!summary) throw new Error("Expected Bodies disclosure");
    summary.open = true;
    await click("Expand Body 1");
    await click("Bottom face");
    const alert = await ui.findByRole("alert");
    expect(within(alert).getByText("The end face is not ahead of the sketch in this direction.")).toBeTruthy();
    expect(open.shown.state.design.steps).toHaveLength(3);
    await click("Pick a different face");
    await click("Top face");
    await ui.findByText("Calculated depth · 20 mm");
    expect(ui.queryByRole("button", { name: "Extrusion depth handle" })).toBeNull();
    await click("Extrude to face");
    await waitFor(() => expect(open.shown.state.design.steps).toHaveLength(4));
    const saved = open.shown.state.design.steps[3];
    expect(saved?.input).toMatchObject({ end: "face", endFace: { kind: "face", face: "s_plate/end" } });
    expect(saved?.input["distance"]).toBeUndefined();
    await waitFor(() => expect(open.shown.isBuilding).toBe(false));
    await click("Extrude 1");
    expect(await ui.findByText("Calculated depth · 20 mm")).toBeTruthy();
    fireEvent.keyDown(editor, { key: "Escape" });
    expect(open.shown.state.design.steps[3]).toEqual(saved);
  } finally {
    open.close();
  }
});
