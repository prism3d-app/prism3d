import { afterEach, expect, spyOn, test } from "bun:test";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import { OtherEngine } from "../../../build/__tests__/steps";
import { type Design, EMPTY_DESIGN, MAX_PARAMETERS, type Step } from "../../../design/design";
import { LocalWorker } from "../../../open/__tests__/workers";
import { OpenDesign } from "../../../open/open-design";
import { element } from "../editor";

customElements.get("cad-editor") ?? customElements.define("cad-editor", element);

const wall = { id: "p_wall", name: "wall", kind: "length", value: "8 mm", note: "Case walls" } as const;
const lip = { id: "p_lip0", name: "lip", kind: "length", value: "wall + 2 mm", note: "" } as const;
const rectangle: Step = {
  id: "s_base",
  name: "Sketch 1",
  type: "sketch",
  version: 11,
  enabled: true,
  madeBy: "person",
  input: {
    shape: "rectangle",
    plane: "xy",
    x: "0 mm",
    y: "0 mm",
    width: "wall",
    height: "20 mm",
    construction: [{ id: "guide_1", startX: "wall / 2", startY: "0 mm", endX: "wall / 2", endY: "20 mm" }],
  },
};
const extrude: Step = {
  id: "s_solid",
  name: "Extrude 1",
  type: "extrude",
  version: 1,
  enabled: true,
  madeBy: "person",
  input: { profile: { kind: "step", step: rectangle.id }, distance: "wall * 2" },
};
const sizes = { ...EMPTY_DESIGN, parameters: [wall, lip] };
const model = { ...sizes, steps: [rectangle, extrude] };

const opened: OpenDesign[] = [];
afterEach(() => {
  for (const open of opened.splice(0)) open.close();
  document.body.replaceChildren();
});

async function mount(design: Design = sizes) {
  const open = new OpenDesign("Case", design, {}, () => new LocalWorker({ start: async () => new OtherEngine() }));
  opened.push(open);
  const editor = Object.assign(new element(), { design: open });
  document.body.append(editor);
  await open.opened;
  await waitFor(() => expect(open.shown.isBuilding).toBe(false));
  const view = within(editor);
  const card = (name: string) => within(view.getByRole("region", { name }));
  const readySize = async (name: string) => {
    const list = within(await view.findByRole("region", { name: "Sizes" }));
    await list.findByRole("button", { name });
    await press(name, list);
  };
  const press = async (name: string, scope = view) => {
    fireEvent.click(scope.getByRole("button", { name }));
    await editor.updateComplete;
  };
  const field = (name: string) => view.getByLabelText<HTMLInputElement>(name, { exact: true });
  const type = async (name: string, value: string) => {
    fireEvent.input(field(name), { target: { value } });
    await editor.updateComplete;
  };
  const getSize = (name: string) => open.shown.state.design.parameters.find((parameter) => parameter.name === name);
  return { open, editor, view, card, press, field, type, getSize, readySize };
}

test("adds a bare length in document inches, edits its kind and note, and moves up or down in ordinary history", async () => {
  const { open, card, press, field, type, getSize, readySize } = await mount({ ...sizes, units: "in" });
  await press("Add size");
  await type("Name", "fit");
  await type("Description (optional)", "Fit");
  await type("Value or formula", ".25");
  await press("Add size", card("Add size"));
  await waitFor(() => expect(getSize("fit")).toMatchObject({ value: ".25 in", kind: "length", note: "Fit" }));
  await readySize("fit");
  fireEvent.change(field("Kind"), { target: { value: "angle" } });
  await type("Description (optional)", "Tilt");
  await type("Value or formula", "35");
  const draft = card("Edit size");
  expect(draft.getByRole("button", { name: "Delete size" })).toHaveProperty("disabled", true);
  await press("Apply changes", draft);
  await waitFor(() => expect(getSize("fit")).toMatchObject({ value: "35 deg", kind: "angle", note: "Tilt" }));

  await readySize("fit");
  expect(field("Kind").value).toBe("angle");
  const order = () => open.shown.state.design.parameters.map(({ name }) => name);
  const lastBuilt = open.drawing.bodies;
  await press("Move up", card("Edit size"));
  await waitFor(() => expect(order()).toEqual(["wall", "fit", "lip"]));
  await readySize("fit");
  await press("Move down", card("Edit size"));
  await waitFor(() => expect(order()).toEqual(["wall", "lip", "fit"]));
  await waitFor(() => expect(card("Sizes").getByRole("button", { name: "fit" })).toBeTruthy());
  expect(open.drawing.bodies).toBe(lastBuilt);
  await press("Undo");
  await waitFor(() => expect(order()).toEqual(["wall", "fit", "lip"]));
  await readySize("fit");
  await press("Delete size", card("Edit size"));
  await waitFor(() => expect(order()).toEqual(["wall", "lip"]));
});

test("a delete refused by the worker lists each exact direct use; only existing editable fields get a jump", async () => {
  const { view, open, card, press, field } = await mount(model);
  await press("Manage sizes");
  await press("wall", card("Sizes"));
  const state = open.shown.state;
  const drawing = open.drawing.bodies;
  await press("Delete size", card("Edit size"));
  const title = "Can’t delete wall";
  await view.findByRole("heading", { name: title });
  const used = card(title);
  const rows = used.getAllByRole("listitem");
  expect(rows.map((row) => within(row).getByText(/wall/).textContent)).toEqual([
    "wall + 2 mm",
    "wall",
    "wall / 2",
    "wall / 2",
    "wall * 2",
  ]);
  expect(used.getByText("Sketch 1 · input.construction.0.startX")).toBeTruthy();
  expect(used.getByText("Sketch 1 · input.construction.0.endX")).toBeTruthy();
  expect(used.getAllByRole("button").map((button) => button.textContent)).toEqual([
    "Open formula",
    "Open width",
    "Open depth",
    "Back to Sizes",
  ]);
  expect(open.shown.state).toBe(state);
  expect(open.drawing.bodies).toBe(drawing);

  await press("Open width", used);
  expect(document.activeElement).toBe(field("Width"));
  expect(field("Width").value).toBe("wall");
  await press("Cancel sketch");
  // The list is still the place to go back to the named size.
  await press("Back to Sizes", card(title));
  await press("wall", card("Sizes"));
  await press("Delete size", card("Edit size"));
  await view.findByRole("heading", { name: title });
  await press("Open depth", card(title));
  expect(document.activeElement).toBe(field("Depth"));
  expect(field("Depth").value).toBe("wall * 2");
  await press("Back to Sizes");
  expect(card("Sizes").getByRole("button", { name: "wall" })).toBeTruthy();
});

test("invalid drafts and lost replies do not change the saved design; a stale draft cannot overwrite newer work", async () => {
  const { open, view, card, press, field, type, getSize } = await mount(model);
  await press("Manage sizes");
  await press("wall", card("Sizes"));
  const edit = card("Edit size");
  const value = () => field("Value or formula");
  const state = open.shown.state;
  const mesh = open.drawing.bodies;
  await type("Value or formula", "lip / 2");
  await press("Apply changes", edit);
  expect((await edit.findByRole("alert")).getAttribute("data-error")).toBe("cycle");
  expect(value().getAttribute("aria-invalid")).toBe("true");
  expect(value().value).toBe("lip / 2");
  expect(open.shown.state).toBe(state);
  expect(open.drawing.bodies).toBe(mesh);

  await type("Name", "Lip");
  await type("Value or formula", "10 mm");
  await press("Apply changes", edit);
  expect((await edit.findByRole("alert")).getAttribute("data-field")).toBe("name");
  expect(field("Name").value).toBe("Lip");
  await type("Name", "thickness");
  const send = spyOn(open, "run")
    .mockResolvedValueOnce({ ok: false, refusal: { code: "unavailable", steps: [extrude.id] } })
    .mockResolvedValueOnce(undefined);
  await press("Apply changes", edit);
  expect((await edit.findByRole("alert")).getAttribute("data-error")).toBe("unavailable");
  await press("Apply changes", edit);
  expect((await edit.findByRole("alert")).getAttribute("data-error")).toBe("unconfirmed");
  expect(value().value).toBe("10 mm");
  expect(getSize("wall")).toBeDefined();
  await open.run({ type: "parameter.change", parameter: lip.id, note: "A later note" });
  await waitFor(() => expect(open.shown.isBuilding).toBe(false));
  await press("Apply changes", edit);
  expect((await edit.findByRole("alert")).getAttribute("data-error")).toBe("changed");
  expect(send).toHaveBeenCalledTimes(3);
  expect(getSize("thickness")).toBeUndefined();
  await press("Cancel", edit);
  expect(view.queryByRole("region", { name: "Edit size" })).toBeNull();
});

test("a valid formula that breaks geometry keeps the last good model, and the saved size can be corrected", async () => {
  const { construction: _construction, ...outline } = rectangle.input;
  const stable = {
    ...model,
    steps: [{ ...rectangle, input: { ...outline, width: "8 mm" } }, extrude],
  };
  const { open, view, card, press, type, readySize, getSize } = await mount(stable);
  const good = open.drawing.bodies;
  expect(good).toHaveLength(1);
  await press("Manage sizes");
  await press("wall", card("Sizes"));
  await type("Value or formula", "-4 mm");
  await press("Apply changes", card("Edit size"));
  await view.findByText("Last good model", { exact: true });
  expect(open.drawing.bodies).toBe(good);
  await readySize("wall");
  await type("Value or formula", "5 mm");
  await press("Apply changes", card("Edit size"));
  await waitFor(() => {
    expect(getSize("wall")?.value).toBe("5 mm");
    expect(open.shown.view?.number).toBe(open.shown.state.number);
  });
  expect(open.shown.failures.size).toBe(0);
  expect(open.drawing.bodies).not.toBe(good);
  await card("Sizes").findByRole("button", { name: "Review depth" });
});

test("a change that would break an angle names its step and deleting offers the exact Revolve field", async () => {
  const sweep = { id: "p_swee", name: "sweep", kind: "angle", value: "120 deg", note: "" } as const;
  const section = {
    ...rectangle,
    input: {
      ...rectangle.input,
      x: "5 mm",
      width: "4 mm",
      construction: [{ id: "axis", startX: "0 mm", startY: "0 mm", endX: "0 mm", endY: "20 mm" }],
    },
  };
  const revolve = {
    ...extrude,
    type: "revolve",
    name: "Revolve 1",
    input: {
      profile: { kind: "step", step: section.id },
      axis: { kind: "item", step: section.id, item: "axis" },
      angle: "sweep",
    },
  };
  const { open, view, card, press, field, type } = await mount({
    ...EMPTY_DESIGN,
    parameters: [sweep],
    steps: [section, revolve],
  });
  await press("Manage sizes");
  await press("sweep", card("Sizes"));
  fireEvent.change(field("Kind"), { target: { value: "length" } });
  await type("Value or formula", "1 in");
  await press("Apply changes", card("Edit size"));
  const refusal = await view.findByRole("alert");
  expect(refusal.getAttribute("data-error")).toBe("kind");
  expect(refusal.getAttribute("data-field")).toBe("input.angle");
  expect(open.shown.state.design.parameters[0]).toEqual(sweep);
  await press("Cancel", card("Edit size"));
  await press("sweep", card("Sizes"));
  await press("Delete size", card("Edit size"));
  const used = within(await view.findByRole("region", { name: "Can’t delete sweep" }));
  await press("Open angle", used);
  expect(document.activeElement).toBe(field("Angle"));
  expect(field("Angle").value).toBe("sweep");
});

test("formula uses open the matching distance in a saved two-sided extrusion", async () => {
  const twoSided = { ...extrude, version: 6, input: { ...extrude.input, oppositeDistance: "wall / 2" } };
  const { open, view, card, press } = await mount({ ...model, steps: [rectangle, twoSided] });
  expect(open.drawing.bodies).toHaveLength(1);
  await press("Manage sizes");
  await press("wall", card("Sizes"));
  await press("Delete size", card("Edit size"));
  const use = within(await view.findByRole("region", { name: "Can’t delete wall" }));
  expect(use.getByText("Extrude 1 · Side 1 distance")).toBeTruthy();
  expect(use.getByText("Extrude 1 · Side 2 distance")).toBeTruthy();
  expect(use.getByText("wall * 2")).toBeTruthy();
  expect(use.getAllByText("wall / 2")).toHaveLength(3);
  await press("Open side 2 distance", use);
  const side2 = await view.findByLabelText<HTMLInputElement>("Side 2 distance");
  await waitFor(() => expect(document.activeElement).toBe(side2));
  expect(side2.value).toBe("wall / 2");
  expect(view.getByLabelText<HTMLInputElement>("Side 1 distance").value).toBe("wall * 2");
  expect(open.shown.state.design.steps[1]?.input).toEqual(twoSided.input);
});

test("pressing Escape discards an unsaved size and applying an unchanged size adds no history", async () => {
  const { open, view, card, press, field, type } = await mount();
  await press("Add size");
  await type("Name", "spare");
  fireEvent.keyDown(field("Name"), { key: "Escape" });
  await view.findByRole("button", { name: "Manage sizes", expanded: false });
  expect(document.activeElement).toBe(view.getByRole("button", { name: "Manage sizes" }));
  await press("Manage sizes");
  await press("wall", card("Sizes"));
  await press("Apply changes", card("Edit size"));
  expect(open.shown.state.design.parameters).toEqual(sizes.parameters);
  expect(open.shown.canUndo).toBe(false);
});

test("the form keeps input and explains an oversized description and a full Sizes list", async () => {
  const parameters = Array.from({ length: MAX_PARAMETERS }, (_, i) => ({
    id: `p_n${String(i).padStart(4, "0")}`,
    name: `n_${i}`,
    kind: "number" as const,
    value: "1",
    note: "",
  }));
  const { view, open, card, type, field, press } = await mount({ ...EMPTY_DESIGN, parameters });
  await press("Add size");
  await type("Name", "spare");
  await type("Value or formula", "1 mm");
  await type("Description (optional)", "x".repeat(1001));
  const form = card("Add size");
  await press("Add size", form);
  expect((await form.findByRole("alert")).getAttribute("data-field")).toBe("note");
  expect(field("Description (optional)").getAttribute("aria-invalid")).toBe("true");
  await type("Description (optional)", "Spare length");
  await press("Add size", form);
  expect((await view.findByRole("alert")).getAttribute("data-error")).toBe("too-large");
  expect(field("Name").value).toBe("spare");
  expect(open.shown.state.design.parameters).toEqual(parameters);
});
