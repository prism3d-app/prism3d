import { afterEach, expect, spyOn, test } from "bun:test";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import { render } from "lit";
import { EMPTY_DESIGN, type Step } from "../../../design/design";
import { engine } from "../../../engine/__tests__/model";
import { LocalWorker } from "../../../open/__tests__/workers";
import { OpenDesign } from "../../../open/open-design";
import { element } from "../editor";
import type { Depth } from "../extrude-draft";
import { ExtrudeFaces } from "../extrude-faces";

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

function openStock() {
  return new OpenDesign(
    "Mount",
    { ...EMPTY_DESIGN, steps: [sketch, solid, outside] },
    {},
    () => new LocalWorker({ start: async () => engine }),
  );
}

test("selects a named plane under Bodies, refuses a bad end, saves the depth-free step and reopens", async () => {
  const open = openStock();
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

const draftOf = (open: OpenDesign): Depth => ({
  open,
  phase: "depth",
  base: open.shown.state,
  source: outside,
  shape: { shape: "rectangle", plane: "xy", x: 40, y: 0, width: 12, height: 10 },
  text: "10 mm",
  end: "face",
});

test("the chooser keeps ambiguous or absent picks out of history and picks a face from the model", async () => {
  const open = openStock();
  try {
    await waitFor(() => expect(open.shown.isBuilding).toBe(false));
    const host = new element();
    const choices: Depth[] = [];
    const picker = new ExtrudeFaces(
      () => true,
      (draft) => choices.push(draft),
      host,
    );
    const draft = draftOf(open);
    picker.open(draft, draft);
    await waitFor(() => expect(picker.drawing?.status).toBe("ready"));
    expect(picker.pick({ kind: "face", body: "s_absent/1", index: 0 })).toBe(true);
    const card = document.createElement("div");
    document.body.append(card);
    render(picker.render(), card);
    expect(within(card).getByRole("alert")).toBeTruthy();
    expect(choices).toHaveLength(0);
    expect(
      picker.pickOnModel(
        { sight: { place: (point) => point, under: (x, y) => [x, y, 0], toward: [0, 0, 1], scale: 1 } },
        { x: 6, y: 5, pointer: "mouse", isShift: false, count: 1 },
      ),
    ).toBe(true);
    expect(choices[0]?.endFace).toMatchObject({ kind: "face", face: "s_plate/end" });
    expect(picker.active).toBe(false);
  } finally {
    open.close();
  }
});

test("canceling a pending face drawing restores the previous mode and ignores its late response", async () => {
  const open = openStock();
  try {
    await waitFor(() => expect(open.shown.isBuilding).toBe(false));
    const pending = Promise.withResolvers<Awaited<ReturnType<OpenDesign["prepareExtrudeFace"]>>>();
    const original = spyOn(open, "prepareExtrudeFace").mockReturnValue(pending.promise);
    const host = new element();
    const choices: Depth[] = [];
    const picker = new ExtrudeFaces(
      () => true,
      (draft) => choices.push(draft),
      host,
    );
    const draft = draftOf(open);
    const previous = { ...draft, end: undefined };
    picker.open(draft, previous);
    const card = document.createElement("div");
    document.body.append(card);
    render(picker.render(), card);
    fireEvent.click(within(card).getByRole("button", { name: "Cancel face pick" }));
    pending.resolve(undefined);
    await pending.promise;
    expect(choices).toEqual([previous]);
    expect(picker.active).toBe(false);
    original.mockRestore();
  } finally {
    open.close();
  }
});

test("unavailable or stale prefix geometry is not used for face picking", async () => {
  const open = openStock();
  try {
    await waitFor(() => expect(open.shown.isBuilding).toBe(false));
    let current = true;
    const choices: Depth[] = [];
    const picker = new ExtrudeFaces(
      () => current,
      (draft) => choices.push(draft),
      new element(),
    );
    const draft = draftOf(open);
    const original = spyOn(open, "prepareExtrudeFace").mockRejectedValue(new Error("No preview"));
    picker.open(draft, draft);
    await waitFor(() => expect(picker.active).toBe(false));
    expect(choices[0]?.issue).toBeDefined();
    picker.open(draft, draft);
    current = false;
    await waitFor(() => expect(picker.active).toBe(false));
    expect(choices).toHaveLength(1);
    original.mockRestore();
  } finally {
    open.close();
  }
});
