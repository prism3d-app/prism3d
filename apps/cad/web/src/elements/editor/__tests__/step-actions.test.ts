import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { BrowserRuntime } from "@prism3d/shared/runtime";
import { ViewportView } from "@prism3d/shared/viewport-view";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import { OtherEngine } from "../../../build/__tests__/steps";
import { EMPTY_DESIGN, type Step } from "../../../design/design";
import { LocalWorker } from "../../../open/__tests__/workers";
import { OpenDesign } from "../../../open/open-design";
import { writePackage } from "../../../package/package";
import { fixture } from "../../../step/__tests__/fixtures";
import { stepDesign } from "../../../step/import-step";
import { element } from "../editor";
import { modelEdges } from "../projection-source";
import { emptySketch } from "../sketch-input";
import { drawing } from "../sketch-mode";

customElements.get("cad-editor") ?? customElements.define("cad-editor", element);
customElements.get("viewport-view") ?? customElements.define("viewport-view", ViewportView);

const sketch: Step = {
  id: "s_base",
  name: "Sketch 1",
  type: "sketch",
  version: 2,
  enabled: true,
  madeBy: "person",
  input: { plane: "xy", shape: "rectangle", x: "0 mm", y: "0 mm", width: "22 mm", height: "14 mm" },
};
const solid: Step = {
  id: "s_solid",
  name: "Extrude 1",
  type: "extrude",
  version: 1,
  enabled: true,
  madeBy: "person",
  input: { profile: { kind: "step", step: sketch.id }, distance: "12 mm" },
};

const opened: OpenDesign[] = [];
function submitStepDialog(dialog: ReturnType<typeof within>, action: string) {
  const form = dialog.getByRole("button", { name: action }).closest("form");
  if (!form) throw new Error("Missing step action form");
  fireEvent.submit(form);
}

const confirmTurnOff = (dialog: ReturnType<typeof within>) => submitStepDialog(dialog, "Turn off step");

const popoverMethods = ["showPopover", "hidePopover"] as const;
const originals = popoverMethods.map((method) => Object.getOwnPropertyDescriptor(HTMLElement.prototype, method));
beforeEach(() => {
  // Happy DOM doesn't implement the top layer. The browser suite exercises the native popover.
  for (const method of popoverMethods)
    Object.defineProperty(HTMLElement.prototype, method, { configurable: true, value() {} });
});
afterEach(() => {
  for (const open of opened.splice(0)) open.close();
  document.body.replaceChildren();
  for (const [index, method] of popoverMethods.entries()) {
    const original = originals[index];
    if (original) Object.defineProperty(HTMLElement.prototype, method, original);
    else Reflect.deleteProperty(HTMLElement.prototype, method);
  }
});

async function mount(
  source: ConstructorParameters<typeof OpenDesign>[1] = { ...EMPTY_DESIGN, steps: [sketch, solid] },
) {
  const worker = new LocalWorker({ start: async () => new OtherEngine() });
  const open = new OpenDesign("Bracket", source, {}, () => worker);
  opened.push(open);
  const editor = Object.assign(new element(), { design: open });
  document.body.append(editor);
  await open.opened;
  await waitFor(() => expect(open.shown.isBuilding).toBe(false));
  await editor.updateComplete;
  const view = within(editor);
  const actions = (step: string) => view.getByRole("button", { name: `Step actions for ${step}` });
  const menu = async (step: string) => {
    fireEvent.click(actions(step));
    await editor.updateComplete;
    return view.getByRole("menu", { name: "Step actions" });
  };
  const rename = async (step: string) => {
    fireEvent.click(within(await menu(step)).getByRole("menuitem", { name: "Rename…" }));
    await editor.updateComplete;
    return within(view.getByRole("dialog", { name: "Rename step" }));
  };
  const field = (dialog: ReturnType<typeof within>) => {
    const input = dialog.getByLabelText("Step name");
    if (!(input instanceof HTMLInputElement)) throw new Error("Missing step name input");
    return input;
  };
  const save = (dialog: ReturnType<typeof within>) => {
    const form = field(dialog).form;
    if (!form) throw new Error("Missing rename form");
    fireEvent.submit(form);
  };
  const turnOff = async (step: string) => {
    fireEvent.click(within(await menu(step)).getByRole("menuitem", { name: "Turn off…" }));
    await editor.updateComplete;
    return within(view.getByRole("dialog", { name: `Turn off ${step}?` }));
  };
  const remove = async (step: string) => {
    fireEvent.click(within(await menu(step)).getByRole("menuitem", { name: "Delete…" }));
    await editor.updateComplete;
    return within(view.getByRole("dialog", { name: `Delete ${step}?` }));
  };
  return { open, worker, view, editor, actions, menu, rename, field, save, turnOff, remove };
}

test("renames only the step, retaining the same reference and model through ordinary Undo and Redo", async () => {
  const { open, view, actions, rename, field, save } = await mount();
  const before = open.shown.state;
  const drawn = open.drawing.bodies;
  const dialog = await rename(sketch.name);
  expect(field(dialog).value).toBe(sketch.name);
  fireEvent.input(field(dialog), { target: { value: "  Mount outline  " } });
  save(dialog);
  await waitFor(() => expect(open.shown.state.design.steps).toEqual([{ ...sketch, name: "Mount outline" }, solid]));
  await waitFor(() => expect(document.activeElement === actions("Mount outline")).toBe(true));
  expect(open.shown.state.number).toBe(before.number + 1);
  expect(open.drawing.bodies).toBe(drawn);
  fireEvent.click(view.getByRole("button", { name: "Undo" }));
  await waitFor(() => expect(open.shown.state.design.steps).toEqual([sketch, solid]));
  fireEvent.click(view.getByRole("button", { name: "Redo" }));
  await waitFor(() => expect(open.shown.state.design.steps[0]?.name).toBe("Mount outline"));
  expect(open.drawing.bodies).toBe(drawn);
});

test("invalid and unchanged names do not add history; Escape restores the invoking control", async () => {
  const { open, view, actions, menu, rename, field, save } = await mount();
  const before = open.shown.state;
  const popover = await menu(solid.name);
  fireEvent.keyDown(popover, { key: "Escape" });
  await waitFor(() => expect(document.activeElement === actions(solid.name)).toBe(true));
  const dialog = await rename(solid.name);
  fireEvent.input(field(dialog), { target: { value: " ".repeat(3) } });
  save(dialog);
  expect(await dialog.findByRole("alert")).toBeTruthy();
  expect(field(dialog).value).toBe(" ".repeat(3));
  expect(field(dialog).getAttribute("aria-invalid")).toBe("true");
  fireEvent(view.getByRole("dialog"), new Event("cancel", { cancelable: true }));
  await waitFor(() => expect(document.activeElement === actions(solid.name)).toBe(true));
  const clean = await rename(solid.name);
  save(clean);
  await waitFor(() => expect(view.queryByRole("dialog")).toBeNull());
  expect(open.shown.state).toBe(before);
});

test("the native menu dismisses without a draft, and keyboard navigation can leave the menu", async () => {
  const { view, editor, actions, menu } = await mount();
  const anchor = actions(sketch.name);
  const openedMenu = await menu(sketch.name);
  expect(anchor.getAttribute("aria-expanded")).toBe("true");
  fireEvent(openedMenu, Object.assign(new Event("toggle"), { newState: "closed" }));
  await editor.updateComplete;
  expect(anchor.getAttribute("aria-expanded")).toBe("false");
  const again = within(await menu(sketch.name));
  const rename = again.getByRole("menuitem", { name: "Rename…" });
  const turnOff = again.getByRole("menuitem", { name: "Turn off…" });
  expect(document.activeElement === rename).toBe(true);
  fireEvent.keyDown(rename, { key: "ArrowDown" });
  expect(document.activeElement === turnOff).toBe(true);
  fireEvent.keyDown(turnOff, { key: "ArrowUp" });
  expect(document.activeElement === rename).toBe(true);
  expect(fireEvent.keyDown(rename, { key: "Tab" })).toBe(true);
  await editor.updateComplete;
  expect(view.queryByRole("menu")).toBeNull();
});

test("a stale rename keeps the draft without replacing the saved name", async () => {
  const { open, editor, rename, field, save } = await mount();
  const first = await rename(solid.name);
  fireEvent.input(field(first), { target: { value: "First draft" } });
  await open.run({ type: "step.change", step: sketch.id, name: "Changed elsewhere" });
  save(first);
  await editor.updateComplete;
  expect(first.getByRole("alert")).toBeTruthy();
  expect(field(first).value).toBe("First draft");
  expect(open.shown.state.design.steps[1]).toEqual(solid);
});

test("a refused rename retains the draft and Cancel closes it", async () => {
  const { open, view, editor, rename, field, save } = await mount();
  const second = await rename(solid.name);
  fireEvent.input(field(second), { target: { value: "Second draft" } });
  const run = spyOn(open, "run").mockResolvedValue(undefined);
  save(second);
  expect(await second.findByRole("alert")).toBeTruthy();
  expect(run).toHaveBeenCalledTimes(1);
  expect(field(second).value).toBe("Second draft");
  expect(open.shown.state.design.steps[1]).toEqual(solid);
  fireEvent.click(second.getByRole("button", { name: "Cancel" }));
  await editor.updateComplete;
  expect(view.queryByRole("dialog")).toBeNull();
  run.mockRestore();
});

test("turning off a step lists dependents before changing history and keeps the last good model", async () => {
  const { open, view, editor, actions, turnOff, menu } = await mount();
  const before = open.shown.state;
  const bodies = open.drawing.bodies;
  const confirmation = await turnOff(sketch.name);
  expect(confirmation.getByRole("list", { name: "Affected steps" })).toBeTruthy();
  expect(confirmation.getByText("02 Extrude 1")).toBeTruthy();
  expect(document.activeElement === confirmation.getByRole("button", { name: "Cancel" })).toBe(true);
  fireEvent.click(confirmation.getByRole("button", { name: "Cancel" }));
  await editor.updateComplete;
  expect(open.shown.state).toBe(before);
  expect(open.drawing.bodies).toBe(bodies);
  await waitFor(() => expect(document.activeElement === actions(sketch.name)).toBe(true));

  confirmTurnOff(await turnOff(sketch.name));
  await waitFor(() => expect(open.shown.failures.has(solid.id)).toBe(true));
  expect(open.shown.state.design.steps).toEqual([{ ...sketch, enabled: false }, solid]);
  expect(open.shown.state.number).toBe(before.number + 1);
  expect(open.drawing.bodies).toBe(bodies);
  expect(view.getByText("Turned off")).toBeTruthy();
  fireEvent.click(within(await menu(sketch.name)).getByRole("menuitem", { name: "Turn back on" }));
  await waitFor(() => expect(open.shown.state.design.steps).toEqual([sketch, solid]));
  await waitFor(() => expect(open.shown.failures.has(solid.id)).toBe(false));
  await waitFor(() => expect(document.activeElement === actions(sketch.name)).toBe(true));
});

test("an unreferenced step still asks for confirmation and Undo redraws its solid", async () => {
  const { open, view, turnOff } = await mount();
  const dialog = await turnOff(solid.name);
  expect(dialog.getByText("No later steps would break.")).toBeTruthy();
  confirmTurnOff(dialog);
  await waitFor(() => expect(open.drawing.bodies).toHaveLength(0));
  fireEvent.click(view.getByRole("button", { name: "Undo" }));
  await waitFor(() => expect(open.drawing.bodies).toHaveLength(1));
  expect(open.shown.state.design.steps).toEqual([sketch, solid]);
});

test("a stale dependency confirmation never submits an override", async () => {
  const { open, turnOff } = await mount();
  const dialog = await turnOff(sketch.name);
  await open.run({ type: "step.change", step: solid.id, name: "Current name" });
  const run = spyOn(open, "run");
  confirmTurnOff(dialog);
  expect(await dialog.findByRole("alert")).toBeTruthy();
  expect(run).not.toHaveBeenCalled();
  expect(open.shown.state.design.steps[0]?.enabled).toBe(true);
  run.mockRestore();
});

test("a refused turn-off keeps the step enabled and the consequence dialog open", async () => {
  const { open, view, editor, turnOff } = await mount();
  const dialog = await turnOff(sketch.name);
  const run = spyOn(open, "run").mockResolvedValue(undefined);
  confirmTurnOff(dialog);
  expect(await dialog.findByRole("alert")).toBeTruthy();
  expect(dialog.getByText("02 Extrude 1")).toBeTruthy();
  expect(open.shown.state.design.steps[0]?.enabled).toBe(true);
  fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
  await editor.updateComplete;
  expect(view.queryByRole("dialog")).toBeNull();
  run.mockRestore();
});

test("the fixed imported original can be renamed but cannot be turned off", async () => {
  const source = stepDesign(await fixture("assembly").bytes(), "Original STEP", {
    names: [],
    units: ["mm"],
    sizeMm: [0, 0, 0],
  });
  const file = await writePackage({ design: source.design, files: source.files });
  if (!file) throw new Error("Expected a source-only CAD package");
  const { menu, open, remove, view, editor } = await mount(file);
  expect(open.drawing.bodies).toHaveLength(2);
  const actions = within(await menu("Original STEP"));
  expect(actions.getByRole("menuitem", { name: "Rename…" })).toBeTruthy();
  expect(actions.queryByRole("menuitem", { name: "Turn off…" })).toBeNull();
  expect(actions.queryByRole("menuitem", { name: "Move…" })).toBeNull();
  fireEvent.keyDown(actions.getByRole("menuitem", { name: "Rename…" }), { key: "Escape" });
  await editor.updateComplete;
  submitStepDialog(await remove("Original STEP"), "Delete step");
  await waitFor(() => expect(open.drawing.bodies).toHaveLength(0));
  fireEvent.click(view.getByRole("button", { name: "Undo delete" }));
  await waitFor(() => expect(open.drawing.bodies).toHaveLength(2));
});

test("delete keeps dependent steps, and Undo delete restores the step and model", async () => {
  const { open, remove, view } = await mount();
  const before = open.shown.state;
  const bodies = open.drawing.bodies;
  const first = await remove(sketch.name);
  expect(first.getByText("02 Extrude 1")).toBeTruthy();
  expect(document.activeElement === first.getByRole("button", { name: "Cancel" })).toBe(true);
  fireEvent.click(first.getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(view.queryByRole("dialog")).toBeNull());
  expect(open.shown.state).toBe(before);

  submitStepDialog(await remove(sketch.name), "Delete step");
  await waitFor(() => expect(open.shown.failures.has(solid.id)).toBe(true));
  expect(open.shown.state.design.steps).toEqual([solid]);
  expect(open.shown.state.number).toBe(before.number + 1);
  expect(open.drawing.bodies).toBe(bodies);
  const undo = await view.findByRole("button", { name: "Undo delete" });
  await waitFor(() => expect(document.activeElement === undo).toBe(true));
  fireEvent.click(undo);
  await waitFor(() => expect(open.shown.state.design.steps).toEqual([sketch, solid]));
  expect(view.queryByRole("button", { name: "Undo delete" })).toBeNull();
});

test("deletion confirmation cannot apply after its reviewed revision changes", async () => {
  const { open, remove } = await mount();
  const dialog = await remove(sketch.name);
  await open.run({ type: "step.change", step: solid.id, name: "New name" });
  const run = spyOn(open, "run");
  submitStepDialog(dialog, "Delete step");
  expect(await dialog.findByRole("alert")).toBeTruthy();
  expect(run).not.toHaveBeenCalled();
  expect(open.shown.state.design.steps[0]).toEqual(sketch);
  run.mockRestore();
});

test("Undo delete cannot undo an intervening edit that is already being sent", async () => {
  const { open, remove, view } = await mount();
  submitStepDialog(await remove(solid.name), "Delete step");
  const undo = await view.findByRole("button", { name: "Undo delete" });
  const edited = open.run({ type: "step.change", step: sketch.id, name: "Changed after delete" });
  fireEvent.click(undo);
  await edited;
  await waitFor(() => expect(view.queryByRole("button", { name: "Undo delete" })).toBeNull());
  expect(open.shown.state.design.steps).toEqual([{ ...sketch, name: "Changed after delete" }]);
});

const guide = { ...sketch, id: "s_guide", name: "Guide sketch" };
const withGuide = { ...EMPTY_DESIGN, steps: [sketch, solid, guide] };

async function moving(app: Awaited<ReturnType<typeof mount>>, name: string) {
  fireEvent.click(within(await app.menu(name)).getByRole("menuitem", { name: "Move…" }));
  const dialog = within(await app.view.findByRole("dialog", { name: `Move ${name}` }));
  return { dialog, position: dialog.getByRole("combobox", { name: "New position" }) };
}

test("the Move dialog blocks a position before a source and commits one safe reorder", async () => {
  const app = await mount(withGuide);
  const { open, view, actions } = app;
  const before = open.shown.state;
  const { dialog, position } = await moving(app, solid.name);
  expect(document.activeElement === position).toBe(true);
  expect(dialog.queryByRole("option", { name: "After Sketch 1 (step 01)" })).toBeNull();

  fireEvent.change(position, { target: { value: sketch.id } });
  await app.editor.updateComplete;
  expect(dialog.getByRole("list", { name: "Affected steps" })).toBeTruthy();
  expect(dialog.getByText("02 Extrude 1")).toBeTruthy();
  expect(dialog.getByRole("button", { name: "Move to beginning" }).hasAttribute("disabled")).toBe(true);
  const run = spyOn(open, "run");
  submitStepDialog(dialog, "Move to beginning");
  expect(run).not.toHaveBeenCalled();

  fireEvent.change(position, { target: { value: "end" } });
  await app.editor.updateComplete;
  expect(dialog.getByText("No steps would break.")).toBeTruthy();
  submitStepDialog(dialog, "Move after Guide sketch");
  await waitFor(() => expect(open.shown.state.design.steps).toEqual([sketch, guide, solid]));
  await waitFor(() => expect(document.activeElement === actions(solid.name)).toBe(true));
  expect(open.shown.state.number).toBe(before.number + 1);
  expect(run).toHaveBeenCalledWith({ type: "step.move", step: solid.id });
  const notice = within(await view.findByRole("status", { name: "Step moved" }));
  expect(notice.getByText("Step 03 · below Guide sketch")).toBeTruthy();
  expect(await notice.findByText("Later steps rebuilt.")).toBeTruthy();
  fireEvent.click(view.getByRole("button", { name: "Undo" }));
  await waitFor(() => expect(open.shown.state.design.steps).toEqual(withGuide.steps));
  expect(view.queryByRole("status", { name: "Step moved" })).toBeNull();
});

test("the Move dialog cannot apply a position chosen for a stale revision", async () => {
  const app = await mount(withGuide);
  const { dialog, position } = await moving(app, solid.name);
  fireEvent.change(position, { target: { value: "end" } });
  await app.editor.updateComplete;
  await app.open.run({ type: "step.change", step: guide.id, name: "Renamed guide" });
  const run = spyOn(app.open, "run");
  submitStepDialog(dialog, "Move after Guide sketch");
  expect(await dialog.findByRole("alert")).toBeTruthy();
  expect(run).not.toHaveBeenCalled();
  expect(app.open.shown.state.design.steps.map(({ id }) => id)).toEqual([sketch.id, solid.id, guide.id]);
});

test("a move can go to the first position only when there is no fixed original", async () => {
  const source = stepDesign(await fixture("assembly").bytes(), "Original STEP", {
    names: [],
    units: ["mm"],
    sizeMm: [0, 0, 0],
  });
  const file = await writePackage({
    design: { ...source.design, steps: [...source.design.steps, sketch, guide] },
    files: source.files,
  });
  if (!file) throw new Error("Expected a source-only CAD package");
  const app = await mount(file);
  const { dialog, position } = await moving(app, guide.name);
  expect(dialog.queryByRole("option", { name: "At the beginning" })).toBeNull();
  fireEvent.change(position, { target: { value: sketch.id } });
  await app.editor.updateComplete;
  submitStepDialog(dialog, "Move after Original STEP");
  await waitFor(() =>
    expect(app.open.shown.state.design.steps.map(({ name }) => name)).toEqual([
      "Original STEP",
      guide.name,
      sketch.name,
    ]),
  );
});

test("turning a disabled step back on still refuses a missing dependency", async () => {
  const disabled = { ...solid, enabled: false };
  const { open, view, menu } = await mount({ ...EMPTY_DESIGN, steps: [disabled] });
  fireEvent.click(within(await menu(solid.name)).getByRole("menuitem", { name: "Turn back on" }));
  const confirmation = within(await view.findByRole("dialog", { name: `Turn back on ${solid.name}?` }));
  expect(await confirmation.findByRole("alert")).toBeTruthy();
  expect(open.shown.state.design.steps).toEqual([disabled]);
  expect(open.shown.canUndo).toBe(false);
});

test("viewing after the first sketch keeps later steps and returns focus without changing the design", async () => {
  const { open, view, editor, actions, menu } = await mount();
  const saved = open.shown.state;
  const bodies = open.drawing.bodies;
  fireEvent.click(within(await menu(sketch.name)).getByRole("menuitem", { name: "View after this step" }));
  await view.findByRole("heading", { name: "Viewing after step 01" });
  expect(editor.viewBodies).toHaveLength(0);
  expect(view.getByText("Later")).toBeTruthy();
  expect(view.queryByRole("button", { name: /^Extrude$/ })).toBeNull();
  const back = view.getByRole("button", { name: "Return to latest" });
  expect(document.activeElement === back).toBe(true);
  fireEvent.keyDown(back, { key: "Escape" });
  await waitFor(() => expect(document.activeElement === actions(sketch.name)).toBe(true));
  expect(editor.viewBodies).toBe(bodies);
  expect(open.shown.state).toBe(saved);
  expect(open.shown.canUndo).toBe(false);
});

test("publishing draft status for the same revision keeps the history menu item usable", async () => {
  const { open, worker, view, editor, menu } = await mount();
  const actions = within(await menu(sketch.name));
  const item = actions.getByRole("menuitem", { name: "View after this step" });
  const previous = open.shown.state.design.steps[0];
  const shown = structuredClone(open.shown);
  worker.dispatchEvent(new MessageEvent("message", { data: { type: "shown", shown: { ...shown, kept: "kept" } } }));
  await editor.updateComplete;
  expect(open.shown.state.number).toBe(shown.state.number);
  expect(open.shown.state.design.steps[0] === previous).toBe(false);
  expect(item.isConnected).toBe(true);
  fireEvent.click(item);
  expect(await view.findByRole("heading", { name: "Viewing after step 01" })).toBeTruthy();
});

test("a refused history drawing leaves the latest model visible", async () => {
  const { open, view, editor, menu } = await mount();
  const current = open.drawing.bodies;
  const draw = spyOn(open, "drawAfterStep").mockResolvedValue({ type: "drawn", status: "too-large" });
  fireEvent.click(within(await menu(sketch.name)).getByRole("menuitem", { name: "View after this step" }));
  await view.findByRole("heading", { name: "Earlier model is unavailable" });
  expect(editor.viewBodies).toBe(current);
  expect(view.queryByText("Later")).toBeNull();
  fireEvent.click(view.getByRole("button", { name: "Return to latest" }));
  await editor.updateComplete;
  expect(view.queryByRole("region", { name: "Step history preview" })).toBeNull();
  draw.mockRestore();
});

test("a new design state dismisses a history preview and ignores its late drawing", async () => {
  const { open, view, editor, menu } = await mount();
  const result = Promise.withResolvers<Awaited<ReturnType<OpenDesign["drawAfterStep"]>>>();
  const draw = spyOn(open, "drawAfterStep").mockReturnValue(result.promise);
  fireEvent.click(within(await menu(sketch.name)).getByRole("menuitem", { name: "View after this step" }));
  await view.findByRole("heading", { name: "Loading step 01…" });
  await open.run({ type: "step.change", step: solid.id, name: "Renamed elsewhere" });
  await waitFor(() => expect(view.queryByRole("region", { name: "Step history preview" })).toBeNull());
  result.resolve({ type: "drawn", status: "ready", bodies: [] });
  await result.promise;
  await editor.updateComplete;
  expect(editor.viewBodies).toBe(open.drawing.bodies);
  expect(view.queryByRole("region", { name: "Step history preview" })).toBeNull();
  draw.mockRestore();
});

async function afterSketch(app: Awaited<ReturnType<typeof mount>>) {
  fireEvent.click(within(await app.menu(sketch.name)).getByRole("menuitem", { name: "View after this step" }));
  await app.view.findByRole("heading", { name: "Viewing after step 01" });
}

async function newHistoryRectangle(app: Awaited<ReturnType<typeof mount>>) {
  fireEvent.click(app.view.getByRole("button", { name: "Sketch" }));
  fireEvent.click(await app.view.findByRole("button", { name: "Start sketch" }));
  const rectangle = within(await app.view.findByRole("form", { name: "Rectangle" }));
  fireEvent.input(rectangle.getByLabelText("Width"), { target: { value: "12 mm" } });
  fireEvent.input(rectangle.getByLabelText("Height"), { target: { value: "5 mm" } });
  return rectangle;
}

test("a base-plane sketch is inserted before the next saved step and one Undo removes it", async () => {
  const app = await mount();
  const { open, view } = app;
  const before = open.shown.state;
  await afterSketch(app);
  fireEvent.click(view.getByRole("button", { name: "Sketch" }));
  const plane = await view.findByRole("button", { name: "Start sketch" });
  fireEvent.keyDown(plane, { key: "Escape" });
  await view.findByRole("heading", { name: "Viewing after step 01" });
  expect(open.shown.state).toBe(before);

  const rectangle = await newHistoryRectangle(app);
  await app.editor.updateComplete;
  for (const option of ["Offset", "Mirror"]) expect(view.queryByRole("button", { name: option })).toBeNull();
  fireEvent.click(rectangle.getByRole("button", { name: "Finish sketch" }));
  await waitFor(() =>
    expect(open.shown.state.design.steps.map(({ name }) => name)).toEqual([sketch.name, "Sketch 2", solid.name]),
  );
  expect(open.shown.state.number).toBe(before.number + 1);
  expect(open.shown.state.design.steps[2]).toEqual(solid);
  await waitFor(() => expect(view.queryByRole("region", { name: "Step history preview" })).toBeNull());
  await waitFor(() => expect(open.drawing.bodies).toHaveLength(1));
  fireEvent.click(view.getByRole("button", { name: "Undo" }));
  await waitFor(() => expect(open.shown.state.design.steps).toEqual(before.design.steps));
});

test("a sketch draft cannot append after its history anchor was removed", async () => {
  const app = await mount();
  const { open } = app;
  await afterSketch(app);
  const rectangle = await newHistoryRectangle(app);
  await open.run({ type: "step.remove", step: solid.id });
  const run = spyOn(open, "run");
  fireEvent.click(rectangle.getByRole("button", { name: "Finish sketch" }));
  expect(await rectangle.findByRole("alert")).toBeTruthy();
  expect(run).not.toHaveBeenCalled();
  expect(open.shown.state.design.steps).toEqual([sketch]);
  run.mockRestore();
});

test("a face sketch uses the earlier solid even when the latest view has a different selected face", async () => {
  const laterSketch = {
    ...sketch,
    id: "s_laterprofile",
    name: "Later profile",
    input: { ...sketch.input, x: "40 mm" },
  };
  const later = {
    ...solid,
    id: "s_latersolid",
    name: "Later solid",
    input: { profile: { kind: "step", step: laterSketch.id }, distance: "30 mm" },
  };
  const app = await mount({ ...EMPTY_DESIGN, steps: [sketch, solid, laterSketch, later] });
  const { open, view } = app;
  const viewport = new ViewportView();
  app.editor.runtime = new BrowserRuntime({
    installed: [{ id: "host", apiBase: "/api/" }],
    placeElement: async () => viewport,
  });
  const selection = open.drawing.selection;
  const currentBody = selection.models.find(({ id }) => id === "s_latersolid/1");
  if (!currentBody?.parts) throw new Error("Missing later body topology");
  const index = currentBody.parts.topology.faces.findIndex(({ names }) => names.includes("s_latersolid/end"));
  selection.click({ body: currentBody.id, kind: "face", index }, false);
  expect(selection.picked[0]?.reference).toMatchObject({ kind: "face", face: "s_latersolid/end" });

  fireEvent.click(within(await app.menu(solid.name)).getByRole("menuitem", { name: "View after this step" }));
  await view.findByRole("heading", { name: "Viewing after step 02" });
  await waitFor(() => expect(viewport.bodies.some(({ id }) => id === "s_solid/1")).toBe(true));
  const sight = viewport.sight;
  if (!sight) throw new Error("Missing viewport camera");
  const [x, y] = sight.place([11, 7, 12]);
  viewport.dispatchEvent(
    new CustomEvent("viewport-click", {
      bubbles: true,
      detail: { x, y, pointer: "mouse", count: 1 },
    }),
  );
  expect(await view.findByText("Top face, Body 1")).toBeTruthy();
  const steps = within(view.getByRole("complementary", { name: "Steps" }));
  const bodies = steps.getByRole("heading", { name: "Bodies" }).closest("details");
  if (!bodies) throw new Error("Missing Bodies disclosure");
  bodies.open = true;
  fireEvent.click(steps.getByRole("button", { name: "Expand Body 1" }));
  const earlier = await steps.findByRole("button", { name: "Top face" });
  fireEvent.click(earlier);
  expect(await view.findByText("Top face, Body 1")).toBeTruthy();
  expect(selection.picked[0]?.reference).toMatchObject({ kind: "face", face: "s_latersolid/end" });

  fireEvent.click(view.getByRole("button", { name: "Sketch" }));
  const face = within(await view.findByRole("region", { name: "Sketch on selected face" }));
  fireEvent.click(face.getByRole("button", { name: "Use this face" }));
  const rectangle = within(await view.findByRole("form", { name: "Rectangle" }));
  fireEvent.input(rectangle.getByLabelText("Width"), { target: { value: "6 mm" } });
  fireEvent.input(rectangle.getByLabelText("Height"), { target: { value: "4 mm" } });
  fireEvent.click(rectangle.getByRole("button", { name: "Finish sketch" }));

  await waitFor(() => expect(open.shown.state.design.steps).toHaveLength(5));
  const inserted = open.shown.state.design.steps[2];
  if (!inserted) throw new Error("Missing inserted sketch");
  expect(inserted.input["face"]).toMatchObject({ kind: "face", face: "s_solid/end" });
  await waitFor(() => expect(open.shown.sketchFrames?.get(inserted.id)?.origin[2]).toBe(12));
  expect(open.shown.state.design.steps.slice(3)).toEqual([laterSketch, later]);
  await open.undo();
  await waitFor(() => expect(open.shown.state.design.steps).toEqual([sketch, solid, laterSketch, later]));
});

test("projecting from history retains an edge that a later Cut removed", async () => {
  const tool: Step = {
    ...sketch,
    id: "s_trimprofile",
    name: "Trim profile",
    version: 10,
    input: {
      ...sketch.input,
      x: "-4 mm",
      y: "-4 mm",
      width: "30 mm",
      height: "22 mm",
      placement: { distance: "8 mm", angle: "0 deg", axis: "across" },
    },
  };
  const trim: Step = {
    ...solid,
    id: "s_trim",
    name: "Trim top",
    version: 2,
    input: { profile: { kind: "step", step: tool.id }, target: { kind: "body", body: "s_solid/1" }, distance: "10 mm" },
  };
  const app = await mount({ ...EMPTY_DESIGN, steps: [sketch, solid, tool, trim] });
  const { open, view, editor } = app;
  const latest = open.drawing.selection.models[0];
  expect(latest?.parts?.topology.faces.some(({ names }) => names.includes("s_solid/end"))).toBe(false);

  fireEvent.click(within(await app.menu(solid.name)).getByRole("menuitem", { name: "View after this step" }));
  await view.findByRole("heading", { name: "Viewing after step 02" });
  const insertion = editor.historyPreview.insertion;
  if (!insertion) throw new Error("Expected a history insertion site");
  const earlierDraft = drawing(open, emptySketch("rectangle", "xy"), { insertion }).mode;
  await newHistoryRectangle(app);
  fireEvent.click(view.getByRole("button", { name: "Project edge" }));
  const project = within(await view.findByRole("form", { name: "Project edges" }));
  const edges = project.getByRole<HTMLSelectElement>("combobox", { name: "Model edge" });
  const edge = project.getByRole<HTMLOptionElement>("option", { name: "Front top edge, Body 1" });
  edges.selectedIndex = edge.index;
  fireEvent.change(edges);
  fireEvent.click(project.getByRole("button", { name: "Project edge" }));
  expect(await project.findByText("Front top edge, Body 1")).toBeTruthy();
  fireEvent.click(project.getByRole("button", { name: "Done" }));
  const restored = within(await view.findByRole("form", { name: "Rectangle" }));
  fireEvent.click(restored.getByRole("button", { name: "Finish sketch" }));

  await waitFor(() => expect(open.shown.state.design.steps).toHaveLength(5));
  const inserted = open.shown.state.design.steps[2];
  expect(inserted?.input["projections"]).toEqual([
    {
      id: "projection_1",
      edge: expect.objectContaining({ kind: "edge", faces: expect.arrayContaining(["s_solid/end"]) }),
    },
  ]);
  expect(open.shown.state.design.steps.slice(3)).toEqual([tool, trim]);
  await waitFor(() => expect(open.shown.view?.number).toBe(open.shown.state.number));
  expect(modelEdges(earlierDraft)).toEqual([]);
  await open.undo();
  await waitFor(() => expect(open.shown.state.design.steps).toEqual([sketch, solid, tool, trim]));
});
