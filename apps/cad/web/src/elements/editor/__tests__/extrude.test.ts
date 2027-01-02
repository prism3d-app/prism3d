import { afterEach, expect, spyOn, test } from "bun:test";
import { BrowserRuntime } from "@prism3d/shared/runtime";
import { ViewportView } from "@prism3d/shared/viewport-view";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import { render } from "lit";
import { OtherEngine } from "../../../build/__tests__/steps";
import { EMPTY_DESIGN, type Step } from "../../../design/design";
import { LocalWorker } from "../../../open/__tests__/workers";
import { OpenDesign } from "../../../open/open-design";
import { element } from "../editor";
import { canChooseEnd, chooseEnd, type Depth, existing, inputOf, profile, targetsOf } from "../extrude-draft";
import { hasExtent } from "../extrude-extent";
import { extrusionGuide, inside } from "../extrude-geometry";
import { ExtrudeHandle } from "../extrude-handle";

customElements.get("cad-editor") ?? customElements.define("cad-editor", element);
customElements.get("viewport-view") ?? customElements.define("viewport-view", ViewportView);

afterEach(() => document.body.replaceChildren());

const rectangle: Step = {
  id: "s_base",
  type: "sketch",
  version: 2,
  name: "Profile",
  enabled: true,
  madeBy: "person",
  input: { shape: "rectangle", plane: "xy", x: "0 mm", y: "0 mm", width: "20 mm", height: "10 mm" },
};

async function start(steps: readonly Step[] = [rectangle]) {
  const view = new ViewportView();
  const runtime = new BrowserRuntime({ installed: [{ id: "host", apiBase: "/api/" }], placeElement: async () => view });
  const open = new OpenDesign(
    "Fixture",
    { ...EMPTY_DESIGN, steps },
    {},
    () => new LocalWorker({ start: async () => new OtherEngine() }),
  );
  const editor = Object.assign(new element(), { design: open, runtime });
  document.body.append(editor);
  const needs = within(editor);
  const press = async (name: string | RegExp) => {
    fireEvent.click(needs.getByRole("button", { name, hidden: true }));
    await editor.updateComplete;
  };
  const depth = () => needs.getByLabelText<HTMLInputElement>("Depth");
  const fill = (value: string) => fireEvent.input(depth(), { target: { value } });
  const submit = () => fireEvent.submit(needs.getByRole("form", { name: "Extrude", hidden: true }));
  await open.opened;
  await waitFor(() => expect(open.shown.isBuilding).toBe(false));
  const canvas = await waitFor(() => {
    const node = view.querySelector("canvas");
    if (!node) throw new Error("Missing viewport canvas");
    return node;
  });
  Object.defineProperties(canvas, { clientWidth: { value: 900 }, clientHeight: { value: 600 } });
  await editor.updateComplete;
  await press("Extrude");
  return { editor, open, needs, press, fill, depth, submit, view };
}

test("an exact depth stays in the preview until one validated command is sent", async () => {
  const { editor, open, press, needs, fill, depth, submit } = await start();
  try {
    await press("Profile · Rectangle");
    expect(depth().value).toBe("10 mm");
    await waitFor(() => expect(editor.viewBodies).toHaveLength(1));
    expect(open.drawing.bodies).toHaveLength(0);
    const run = spyOn(open, "run");
    fill("0");
    submit();
    await waitFor(() => expect(needs.getByText(/greater than zero/)).toBeTruthy());
    expect(run).not.toHaveBeenCalled();
    fill("3 cm / 2");
    submit();
    await waitFor(() => expect(open.shown.state.design.steps).toHaveLength(2));
    expect(run).toHaveBeenCalledTimes(1);
    expect(open.shown.state.design.steps[1]?.input).toEqual({
      profile: { kind: "step", step: "s_base" },
      distance: "3 cm / 2",
    });
    await waitFor(() => expect(open.drawing.bodies).toHaveLength(1));
    const original = open.drawing.bodies[0]?.id;
    await press("Extrude 1");
    await waitFor(() => expect(editor.viewBodies[0]?.id).not.toBe(original));
    fill("21 mm");
    fireEvent.keyDown(depth(), { key: "Escape" });
    await editor.updateComplete;
    expect(editor.viewBodies[0]?.id).toBe(original);
    expect(run).toHaveBeenCalledTimes(1);
  } finally {
    open.close();
  }
});

test("a bad outline is refused and Edit sketch returns to the source", async () => {
  const { editor, open, needs, press } = await start([{ ...rectangle, input: { ...rectangle.input, width: "0 mm" } }]);
  try {
    expect(needs.getByText(/usable closed outline/)).toBeTruthy();
    await press("Profile");
    expect(editor.querySelector("#cad-extrude-depth")).toBeNull();
    await press("Edit sketch");
    expect(needs.getByLabelText<HTMLInputElement>("Width").value).toBe("0 mm");
    expect(open.shown.state.design.steps).toHaveLength(1);
  } finally {
    open.close();
  }
});

test("the sketch drawing picks only inside the profile and no profile is a cancellable state", async () => {
  const empty = await start([]);
  try {
    expect(empty.needs.getByText(/Make a sketch first/)).toBeTruthy();
    await empty.press("Cancel Extrude");
    expect(empty.editor.extruding).toBe(false);
  } finally {
    empty.open.close();
    empty.editor.remove();
  }
  const { editor, open, needs } = await start();
  try {
    const sheet = needs.getByRole("img", { name: "XY sketch canvas", hidden: true });
    sheet.getBoundingClientRect = () => new DOMRect(0, 0, 270, 270);
    fireEvent.click(sheet, { clientX: 135, clientY: 30 });
    await editor.updateComplete;
    expect(editor.querySelector("#cad-extrude-depth")).toBeNull();
    fireEvent.click(sheet, { clientX: 135, clientY: 135 });
    await editor.updateComplete;
    expect(editor.querySelector("#cad-extrude-depth")).toBeTruthy();
  } finally {
    open.close();
  }
});

test("a worker refusal keeps the pending depth for correction", async () => {
  const { open, press, needs, fill, submit, depth } = await start();
  try {
    spyOn(open, "previewExtrude").mockResolvedValueOnce(undefined);
    await press("Profile · Rectangle");
    submit();
    await waitFor(() => expect(needs.getByText(/could not make a solid/)).toBeTruthy());
    fill("8 mm");
    spyOn(open, "run").mockResolvedValueOnce(undefined);
    submit();
    await waitFor(() => expect(needs.getByText(/still here/)).toBeTruthy());
    expect(depth().value).toBe("8 mm");
    expect(open.shown.state.design.steps).toHaveLength(1);
  } finally {
    open.close();
  }
});

const plate: Step = {
  id: "s_plate",
  type: "extrude",
  version: 1,
  name: "Plate",
  madeBy: "person",
  enabled: true,
  input: { profile: { kind: "step", step: rectangle.id }, distance: "20 mm" },
};

test("leaving a changed saved depth validates the formula and commits only a usable preview", async () => {
  const { open, editor, needs, press, depth, fill } = await start([rectangle, plate]);
  try {
    await press("Cancel Extrude");
    await press("Plate");
    const base = open.shown.state;
    const bodies = open.drawing.bodies;
    fireEvent.blur(depth());
    expect(open.shown.state).toBe(base);
    fill("20 mm + 30 deg");
    fireEvent.blur(depth());
    await editor.updateComplete;
    expect(depth().getAttribute("aria-invalid")).toBe("true");
    expect(depth().value).toBe("20 mm + 30 deg");
    expect(open.drawing.bodies).toBe(bodies);
    fill("1 in / 2");
    await editor.updateComplete;
    const arrow = needs.getByRole("button", { name: "Extrusion depth handle", hidden: true });
    fireEvent.blur(depth(), { relatedTarget: arrow });
    expect(editor.extruding).toBe(true);
    expect(open.shown.state).toBe(base);
    // Some platforms do not focus the button on pointer down.
    spyOn(arrow, "setPointerCapture").mockImplementation(() => undefined);
    fireEvent.pointerDown(arrow, { pointerId: 1, button: 0 });
    fireEvent.blur(depth());
    expect(editor.extruding).toBe(true);
    expect(open.shown.state).toBe(base);
    fireEvent.pointerCancel(arrow, { pointerId: 1 });
    fireEvent.blur(depth());
    await waitFor(() => expect(editor.extruding).toBe(false));
    expect(open.shown.state.design.steps[1]?.input["distance"]).toBe("1 in / 2");
  } finally {
    open.close();
  }
});

function circleAt(x: number): Step {
  return {
    ...rectangle,
    id: "s_hole",
    name: "Hole",
    input: { shape: "circle", plane: "xy", x: `${x} mm`, y: "5 mm", diameter: "4 mm" },
  };
}

test("only a new cut on its own support defaults inward; saved cuts keep their direction", async () => {
  const circle = circleAt(10);
  const attached: Step = {
    ...circle,
    version: 3,
    input: { ...circle.input, face: { kind: "face", face: "s_plate/end" } },
  };
  // The supporting face was picked on the plate, not on this other solid which extends above it.
  const other = { ...plate, id: "s_other", name: "Other", input: { ...plate.input, distance: "30 mm" } };
  const { open } = await start([rectangle, plate, attached, other]);
  try {
    const shape = profile(attached, open)?.shape;
    const [support, different] = targetsOf(open);
    if (!shape?.frame || !support || !different) throw new Error("Missing resolved face and targets");
    const draft: Depth = { phase: "depth", open, base: open.shown.state, source: attached, shape, text: "4 mm" };
    const pointed = { ...draft, target: support };
    expect(inputOf(pointed)).toMatchObject({ distance: "4 mm", reverse: true, target: { body: "s_plate/1" } });
    expect(inputOf({ ...draft, target: different })).not.toHaveProperty("reverse");
    expect(inputOf(draft)).not.toHaveProperty("reverse");
    const prev = { ...plate, version: 2, id: "s_saved" };
    expect(inputOf({ ...pointed, step: prev })).not.toHaveProperty("reverse");
    const savedReverse = { ...prev, version: 3 };
    expect(inputOf({ ...pointed, step: savedReverse, reverse: true })).toMatchObject({ reverse: true });
  } finally {
    open.close();
  }
});

test("a through-all draft keeps the target and direction, but does not use its typed depth", async () => {
  const source = circleAt(10);
  const { open } = await start([rectangle, plate, source]);
  try {
    const shape = profile(source, open)?.shape;
    const [target] = targetsOf(open);
    if (!shape || !target) throw new Error("Missing the sketch and target");
    const draft: Depth = { phase: "depth", open, base: open.shown.state, source, shape, text: "not a length" };
    expect(chooseEnd(draft, "through")).toBe(draft);
    const cut = { ...draft, target, issue: "Earlier depth is invalid" };
    const through = chooseEnd(cut, "through");
    expect(hasExtent(cut)).toBe(false);
    expect(hasExtent(through)).toBe(true);
    expect(through.issue).toBeUndefined();
    expect(inputOf(through)).toEqual({
      profile: { kind: "step", step: "s_hole" },
      target: { kind: "body", body: "s_plate/1" },
      end: "through",
    });
    expect(chooseEnd(through, undefined).text).toBe("not a length");
    const saved: Step = { ...plate, id: "s_saved", version: 4, input: { ...inputOf(through), reverse: true } };
    const reopened = existing(open, saved);
    if (!reopened) throw new Error("Missing reopened Through all draft");
    expect(canChooseEnd(reopened)).toBe(true);
    expect(inputOf(reopened)).toMatchObject({ end: "through", reverse: true });
    const old = { ...reopened, step: { ...saved, version: 3 }, end: undefined };
    expect(canChooseEnd(old)).toBe(false);
    expect(chooseEnd(old, "through")).toBe(old);
  } finally {
    open.close();
  }
});

test("Cut explicitly picks its only body, previews removed material, and reopening fixes the result and target", async () => {
  const { editor, open, press, needs, fill, depth, submit, view } = await start([rectangle, plate, circleAt(10)]);
  try {
    await press("Hole · Circle");
    expect(needs.getByRole("button", { name: "New body", hidden: true }).getAttribute("aria-pressed")).toBe("true");
    await press("Cut");
    expect(needs.queryByLabelText("Depth")).toBeNull();
    expect(view.bodies[0]?.highlighted).toBe(true);
    const chooser = needs.getByRole("region", { name: "Choose the body to cut", hidden: true });
    fireEvent.click(within(chooser).getByRole("button", { name: "Body 1", hidden: true }));
    await waitFor(() => expect(view.bodies.find((body) => body.translucent)).toBeDefined());
    await press("New body");
    await waitFor(() => expect(view.bodies.find((body) => body.translucent)).toBeUndefined());
    await press("Cut");
    const chooseAgain = needs.getByRole("region", { name: "Choose the body to cut", hidden: true });
    fireEvent.click(within(chooseAgain).getByRole("button", { name: "Body 1", hidden: true }));
    await waitFor(() => expect(view.bodies.find((body) => body.translucent)).toBeDefined());
    expect(view.bodies.find((body) => body.color)?.color).toEqual([0.95, 0.24, 0.18]);
    expect(open.drawing.bodies.map(({ id }) => String(id))).toEqual(["s_plate/1"]);
    expect(open.shown.state.design.steps).toHaveLength(3);
    fill("8 mm");
    submit();
    await waitFor(() => expect(open.shown.state.design.steps).toHaveLength(4));
    await waitFor(() => expect(!editor.extruding && !open.shown.isBuilding).toBe(true));
    const step = open.shown.state.design.steps[3];
    expect(step?.input).toEqual({
      profile: { kind: "step", step: "s_hole" },
      target: { kind: "body", body: "s_plate/1" },
      distance: "8 mm",
    });
    await press("Extrude 1");
    expect(depth().value).toBe("8 mm");
    expect(needs.queryByRole("group", { name: "Extrusion result", hidden: true })).toBeNull();
    const form = needs.getByRole("form", { name: "Extrude", hidden: true });
    expect(within(form).queryByRole("button", { name: "Body 1", hidden: true })).toBeNull();
    fill("6 mm");
    submit();
    await waitFor(() => expect(open.shown.state.design.steps[3]?.input["distance"]).toBe("6 mm"));
    expect(open.shown.state.design.steps[3]?.id).toBe(step?.id);
  } finally {
    open.close();
  }
});

test("two distances validate independently and reopen as one undoable extrusion", async () => {
  const { editor, open, press, needs, submit, view } = await start();
  try {
    await press("Profile · Rectangle");
    await press("Two sides");
    const first = needs.getByLabelText<HTMLInputElement>("Side 1 distance");
    const second = needs.getByLabelText<HTMLInputElement>("Side 2 distance");
    fireEvent.input(first, { target: { value: "12 mm / 2" } });
    fireEvent.input(second, { target: { value: "0" } });
    await editor.updateComplete;
    expect(first.getAttribute("aria-invalid")).toBe("false");
    expect(second.getAttribute("aria-invalid")).toBe("true");
    expect(needs.getByText(/^Side 2: Enter a depth greater than zero/)).toBeTruthy();
    expect(view.bodies).toBe(open.drawing.bodies);
    const run = spyOn(open, "run");
    submit();
    expect(run).not.toHaveBeenCalled();

    fireEvent.input(second, { target: { value: "3 mm" } });
    await waitFor(() => expect(view.bodies.some(({ id }) => id === "s_preview/1")).toBe(true));
    submit();
    await waitFor(() => expect(!editor.extruding && !open.shown.isBuilding).toBe(true));
    expect(run).toHaveBeenCalledTimes(1);
    expect(open.shown.state.design.steps[1]).toMatchObject({
      version: 6,
      input: { profile: { kind: "step", step: rectangle.id }, distance: "12 mm / 2", oppositeDistance: "3 mm" },
    });
    await press("Extrude 1");
    expect(needs.getByLabelText<HTMLInputElement>("Side 1 distance").value).toBe("12 mm / 2");
    expect(needs.getByLabelText<HTMLInputElement>("Side 2 distance").value).toBe("3 mm");
    fireEvent.keyDown(needs.getByLabelText("Side 2 distance"), { key: "Escape" });
    await editor.updateComplete;
    await press("Undo");
    await waitFor(() => expect(open.shown.state.design.steps).toEqual([rectangle]));
  } finally {
    open.close();
  }
});

test("dragging the opposite handle only changes its own field and cancel restores its expression", async () => {
  const { editor, open, press, needs } = await start();
  try {
    await press("Profile · Rectangle");
    await press("Two sides");
    const field = needs.getByLabelText<HTMLInputElement>("Side 2 distance");
    fireEvent.input(field, { target: { value: "8 mm / 2" } });
    await editor.updateComplete;
    const select = (side: number) => needs.getByRole("button", { name: `Side ${side} distance handle`, hidden: true });
    const first = select(1);
    const second = select(2);
    const other = spyOn(first, "setPointerCapture").mockImplementation(() => undefined);
    spyOn(second, "setPointerCapture").mockImplementation(() => undefined);
    const pointer = { clientX: 120, clientY: 120, pointerId: 1, button: 0 };
    fireEvent.pointerDown(second, pointer);
    fireEvent.pointerDown(first, { ...pointer, pointerId: 2 });
    expect(other).not.toHaveBeenCalled();
    fireEvent.pointerMove(second, { ...pointer, clientY: 150 });
    await editor.updateComplete;
    expect(field.value).not.toBe("8 mm / 2");
    expect(needs.getByLabelText<HTMLInputElement>("Side 1 distance").value).toBe("10 mm");
    fireEvent.pointerCancel(second, pointer);
    await editor.updateComplete;
    expect(field.value).toBe("8 mm / 2");
    fireEvent.pointerDown(second, pointer);
    fireEvent.pointerUp(second, { ...pointer, clientY: 150 });
    await waitFor(() => expect(open.shown.state.design.steps).toHaveLength(2));
    expect(open.shown.state.design.steps[1]?.input["distance"]).toBe("10 mm");
  } finally {
    open.close();
  }
});

test("a reopened Cut upgrades to two sides and returns to one side without losing its target", async () => {
  const hole = circleAt(10);
  const cut: Step = {
    ...plate,
    id: "s_pocket",
    name: "Pocket",
    version: 2,
    input: { profile: { kind: "step", step: hole.id }, target: { kind: "body", body: "s_plate/1" }, distance: "4 mm" },
  };
  const { editor, open, press, needs, submit, view } = await start([rectangle, plate, hole, cut]);
  try {
    await press("Cancel Extrude");
    await press("Pocket");
    await press("Two sides");
    expect(needs.getByLabelText<HTMLInputElement>("Side 2 distance").value).toBe("4 mm");
    await waitFor(() => expect(view.bodies.some(({ translucent }) => translucent)).toBe(true));
    const run = spyOn(open, "run");
    submit();
    await waitFor(() =>
      expect(run).toHaveBeenCalledWith({
        type: "step.change",
        step: cut.id,
        version: 6,
        input: { ...cut.input, oppositeDistance: "4 mm" },
      }),
    );
    expect(await run.mock.results[0]?.value).toEqual({ ok: true, value: [] });
    await waitFor(() => expect(open.shown.state.design.steps[3]?.version).toBe(6));
    await waitFor(() => expect(!editor.extruding && !open.shown.isBuilding).toBe(true));
    expect(open.shown.state.design.steps[3]).toMatchObject({
      version: 6,
      input: { ...cut.input, oppositeDistance: "4 mm" },
    });
    await press("Pocket");
    await press("One side");
    expect(needs.queryByLabelText("Side 2 distance")).toBeNull();
    expect(needs.getByLabelText<HTMLInputElement>("Depth").value).toBe("4 mm");
    submit();
    await waitFor(() => expect(open.shown.state.design.steps[3]).toEqual({ ...cut, version: 6 }));
  } finally {
    open.close();
  }
});

test("Cut can back out of target picking, and a refusal sends no command", async () => {
  const { editor, open, press, needs, submit, depth, view } = await start([rectangle, plate, circleAt(40)]);
  try {
    await press("Hole · Circle");
    await press("Cut");
    await press("Back to Extrude");
    expect(depth().value).toBe("10 mm");
    await press("Cut");
    const sight = view.sight;
    if (!sight) throw new Error("Missing viewport camera");
    const [x, y] = sight.place([10, 5, 20]);
    view.dispatchEvent(
      new CustomEvent("viewport-click", { bubbles: true, detail: { x, y, pointer: "mouse", count: 1 } }),
    );
    await editor.updateComplete;
    const run = spyOn(open, "run");
    submit();
    await waitFor(() => expect(needs.getByText(/would not remove anything/)).toBeTruthy());
    expect(run).not.toHaveBeenCalled();
    expect(open.shown.state.design.steps).toHaveLength(3);
    fireEvent.keyDown(depth(), { key: "Escape" });
    await editor.updateComplete;
    expect(editor.extruding).toBe(false);
    expect(view.bodies.filter(({ geometry }) => !geometry.lines)).toEqual([...open.drawing.bodies]);
  } finally {
    open.close();
  }
});

test.each([
  ["empty", /would remove all/],
  ["split", /would split/],
  ["no-material", /would not remove anything/],
  ["unavailable", /could not be previewed/],
] as const)("Through all keeps a refused %s cut out of history", async (reason, message) => {
  const { open, view, needs, press } = await start([rectangle, plate, circleAt(10)]);
  try {
    await press("Hole · Circle");
    await press("Cut");
    const chooser = needs.getByRole("region", { name: "Choose the body to cut", hidden: true });
    fireEvent.click(within(chooser).getByRole("button", { name: "Body 1", hidden: true }));
    await waitFor(() => expect(view.bodies.some(({ translucent }) => translucent)).toBe(true));
    const preview = spyOn(open, "previewCut").mockResolvedValue({ status: "refused", reason });
    const run = spyOn(open, "run");
    await press("Through all");
    const knowsWhy = () => message.test(needs.getByRole("alert", { hidden: true }).textContent ?? "");
    await waitFor(() => expect(knowsWhy()).toBe(true));
    expect(view.bodies).toBe(open.drawing.bodies);
    expect(needs.queryByLabelText("Depth")).toBeNull();
    expect(preview).toHaveBeenCalledWith(
      open.shown.state.number,
      expect.objectContaining({ end: "through" }),
      undefined,
    );
    const chip = needs.getByRole("button", { name: "Through all", hidden: true });
    fireEvent.keyDown(chip, { key: "Enter", repeat: true });
    fireEvent.keyDown(chip, { key: " ", repeat: true });
    fireEvent.keyDown(chip, { key: "Enter" });
    const commit = needs.getByRole<HTMLButtonElement>("button", { name: "Cut through all", hidden: true });
    expect(commit.disabled).toBe(true);
    await waitFor(() => expect(knowsWhy()).toBe(true));
    expect(run).not.toHaveBeenCalled();
    expect(open.shown.state.design.steps).toHaveLength(3);
  } finally {
    open.close();
  }
});

test("Enter commits a valid Through all preview when its chip is already selected", async () => {
  const { open, view, needs, press } = await start([rectangle, plate, circleAt(10)]);
  try {
    await press("Hole · Circle");
    await press("Cut");
    const chooser = needs.getByRole("region", { name: "Choose the body to cut", hidden: true });
    fireEvent.click(within(chooser).getByRole("button", { name: "Body 1", hidden: true }));
    await waitFor(() => expect(view.bodies.some(({ translucent }) => translucent)).toBe(true));
    await press("Through all");
    const chip = needs.getByRole("button", { name: "Through all", hidden: true });
    const commit = needs.getByRole<HTMLButtonElement>("button", { name: "Cut through all", hidden: true });
    await waitFor(() => expect(commit.disabled).toBe(false));
    const run = spyOn(open, "run").mockResolvedValueOnce(undefined);
    fireEvent.keyDown(chip, { key: "Enter", repeat: true });
    expect(run).not.toHaveBeenCalled();
    fireEvent.keyDown(chip, { key: "Enter" });
    await waitFor(() => expect(needs.queryByRole("alert", { hidden: true })).not.toBeNull());
    await waitFor(() => expect(commit.disabled).toBe(false));
    expect(open.shown.state.design.steps).toHaveLength(3);
    fireEvent.click(commit);
    fireEvent.submit(needs.getByRole("form", { name: "Extrude", hidden: true }));
    await waitFor(() => expect(open.shown.state.design.steps[3]?.input).toMatchObject({ end: "through" }));
    expect(run).toHaveBeenCalledTimes(2);
  } finally {
    open.close();
  }
});

test("Cut with no body explains what to do and can return to New body", async () => {
  const { open, press, needs, depth } = await start();
  try {
    await press("Profile · Rectangle");
    await press("Cut");
    expect(needs.getByText(/There is no body to cut/)).toBeTruthy();
    await press("Back to Extrude");
    expect(depth().value).toBe("10 mm");
  } finally {
    open.close();
  }
});

test("the circle preview handle sizes the candidate and pointer cancel restores the exact depth", async () => {
  const circle = { ...rectangle, input: { shape: "circle", plane: "xy", x: "0 mm", y: "0 mm", diameter: "12 mm" } };
  const { editor, open, needs, view, fill, depth } = await start([circle]);
  try {
    const sheet = needs.getByRole("img", { name: "XY sketch canvas", hidden: true });
    sheet.getBoundingClientRect = () => new DOMRect(0, 0, 270, 270);
    fireEvent.click(sheet, { clientX: 135, clientY: 135 });
    await waitFor(() => expect(view.bodies).toHaveLength(1));
    fill("3 cm / 2");
    await editor.updateComplete;
    const arrow = needs.getByRole("button", { name: "Extrusion depth handle", hidden: true });
    spyOn(arrow, "setPointerCapture").mockImplementation(() => undefined);
    const at = { clientX: 50, clientY: 60, pointerId: 1, button: 0 };
    fireEvent.pointerDown(arrow, at);
    fireEvent.pointerMove(arrow, { ...at, clientY: 40 });
    await editor.updateComplete;
    expect(depth().value).not.toBe("3 cm / 2");
    expect(open.shown.state.design.steps).toHaveLength(1);
    fireEvent.pointerCancel(arrow, at);
    await editor.updateComplete;
    expect(depth().value).toBe("3 cm / 2");
    fireEvent.pointerDown(arrow, at);
    fireEvent.pointerUp(arrow, { ...at, clientY: 30 });
    await waitFor(() => expect(open.shown.state.design.steps).toHaveLength(2));
    expect(Number.parseFloat(String(open.shown.state.design.steps[1]?.input["distance"]))).toBeGreaterThan(15);
  } finally {
    open.close();
  }
});

test("the preview arrow follows the plane normal and supports a view straight down that normal", () => {
  const [x, y] = [2, 3];
  const shape = { shape: "circle", plane: "xz", x, y, diameter: 4 } as const;
  const plain = extrusionGuide(shape, 5, {
    place: ([x, y, z]) => [x, y, z],
    under: () => [0, 0, 0],
    scale: 1,
    toward: [0, 0, 1],
  });
  expect(plain.handle).toEqual({ x: 2, y: -5, dx: 0, dy: -1, rate: 1 });
  expect(plain.base.split(" ")).toHaveLength(64);
  const inward = extrusionGuide(
    shape,
    5,
    {
      place: ([x, y, z]) => [x, y, z],
      under: () => [0, 0, 0],
      scale: 1,
      toward: [0, 0, 1],
    },
    true,
  );
  expect(inward.handle).toEqual({ x: 2, y: 5, dx: 0, dy: 1, rate: 1 });
  const edgeOn = extrusionGuide({ shape: "rectangle", plane: "xy", x, y, width: 4, height: 5 }, 5, {
    place: ([x, y, z]) => [x, y, z],
    under: () => [0, 0, 0],
    scale: 2,
    toward: [0, 0, 1],
  });
  expect(edgeOn.handle).toEqual({ x: 4, y: 5.5, dx: 0, dy: -1, rate: 0.5 });
});

test("a line profile is selectable inside its polygon and places the inward handle at its average vertex", () => {
  const shape = {
    shape: "line",
    plane: "xy",
    x: 0,
    y: 0,
    curves: [
      { kind: "line", item: "line_1", from: [0, 0], to: [9, 0] },
      { kind: "line", item: "line_2", from: [9, 0], to: [0, 6] },
      { kind: "line", item: "line_3", from: [0, 6], to: [0, 0] },
    ],
  } as const;
  expect(inside(shape, [2, 2])).toBe(true);
  expect(inside(shape, [8, 5])).toBe(false);
  const guide = extrusionGuide(
    shape,
    5,
    {
      place: ([x, y, z]) => [x, y + z, z],
      under: () => [0, 0, 0],
      scale: 1,
      toward: [0, 0, 1],
    },
    true,
  );
  expect(guide.handle).toEqual({ x: 3, y: -3, dx: 0, dy: -1, rate: 1 });
  expect(guide.sides).toHaveLength(3);
});

test("the depth handle previews, commits on release and restores on capture loss", () => {
  const begin = spyOn({ call: () => true }, "call");
  const move = spyOn({ call: (_depth: number) => undefined }, "call");
  const commit = spyOn({ call: (_depth: number) => undefined }, "call");
  const restore = spyOn({ call: () => undefined }, "call");
  const submit = spyOn({ call: () => undefined }, "call");
  const handle = new ExtrudeHandle(begin, move, commit, restore);
  const view = { x: 10, y: 10, dx: 0, dy: -1, rate: 0.5 };
  render(handle.render(view, 10, 100, 100, false, submit), document.body);
  const button = within(document.body).getByRole("button", { name: "Extrusion depth handle", hidden: true });
  const capture = spyOn(button, "setPointerCapture").mockImplementation(() => undefined);
  const at = { clientX: 50, clientY: 60, pointerId: 2, button: 0 };
  fireEvent.pointerDown(button, { ...at, button: 2 });
  expect(begin).not.toHaveBeenCalled();
  fireEvent.pointerDown(button, at);
  expect(capture).toHaveBeenCalledWith(2);
  fireEvent.pointerMove(button, { ...at, clientY: 40 });
  expect(move).toHaveBeenCalledWith(20);
  fireEvent.pointerUp(button, { ...at, clientY: 34 });
  expect(commit).toHaveBeenCalledWith(23);
  fireEvent.pointerDown(button, at);
  fireEvent.pointerUp(button, at);
  expect(restore).toHaveBeenCalledTimes(1);
  fireEvent.pointerDown(button, at);
  fireEvent.pointerCancel(button, at);
  expect(restore).toHaveBeenCalledTimes(2);
  fireEvent.keyDown(button, { key: "Enter" });
  expect(submit).toHaveBeenCalledTimes(1);
});
