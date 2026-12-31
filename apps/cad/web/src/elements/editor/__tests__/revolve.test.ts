import { afterEach, expect, spyOn, test } from "bun:test";
import { BrowserRuntime } from "@prism3d/shared/runtime";
import { ViewportView } from "@prism3d/shared/viewport-view";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import { OtherEngine } from "../../../build/__tests__/steps";
import { EMPTY_DESIGN, type Step } from "../../../design/design";
import { LocalWorker } from "../../../open/__tests__/workers";
import type { Drawn } from "../../../open/drawing";
import { OpenDesign } from "../../../open/open-design";
import { element } from "../editor";
import { type AngleDraft, angleOf, existingRevolve, revolveInput, sketchAxes } from "../revolve-draft";

customElements.get("cad-editor") ?? customElements.define("cad-editor", element);
customElements.get("viewport-view") ?? customElements.define("viewport-view", ViewportView);

const sketch: Step = {
  id: "s_ring",
  type: "sketch",
  version: 11,
  name: "Section",
  enabled: true,
  madeBy: "person",
  input: {
    shape: "rectangle",
    plane: "xy",
    x: "5 mm",
    y: "2 mm",
    width: "3 mm",
    height: "4 mm",
    construction: [
      { id: "axis", startX: "0 mm", startY: "-2 mm", endX: "0 mm", endY: "8 mm" },
      { id: "cross", startX: "6 mm", startY: "-2 mm", endX: "6 mm", endY: "8 mm" },
    ],
  },
};
const pad: Step = {
  ...sketch,
  id: "s_solid",
  type: "extrude",
  version: 1,
  name: "Support",
  input: { profile: { kind: "step", step: sketch.id }, distance: "4 mm" },
};
const sessions: OpenDesign[] = [];
afterEach(() => {
  document.body.replaceChildren();
  for (const session of sessions.splice(0)) session.close();
});

async function start(steps = [sketch]) {
  const view = new ViewportView();
  const runtime = new BrowserRuntime({ installed: [{ id: "host", apiBase: "/api/" }], placeElement: async () => view });
  const open = new OpenDesign(
    "Fixture",
    { ...EMPTY_DESIGN, steps },
    {},
    () => new LocalWorker({ start: async () => new OtherEngine() }),
  );
  sessions.push(open);
  const editor = Object.assign(new element(), { design: open, runtime });
  document.body.append(editor);
  await waitFor(() => expect(open.shown.view?.number).toBe(open.shown.state.number));
  await editor.updateComplete;
  await view.updateComplete;
  const canvas = view.querySelector("canvas");
  if (!canvas) throw new Error("Expected the viewport canvas");
  Object.defineProperties(canvas, { clientWidth: { value: 960 }, clientHeight: { value: 680 } });
  canvas.getBoundingClientRect = () => new DOMRect(0, 0, 960, 680);
  const ui = within(editor);
  const press = async (name: string | RegExp) => {
    fireEvent.click(ui.getByRole("button", { name, hidden: true }));
    await editor.updateComplete;
  };
  const field = () => ui.getByLabelText("Angle") as HTMLInputElement;
  const form = () => ui.getByRole("form", { name: "Revolve", hidden: true });
  const submit = () => fireEvent.submit(form());
  const fill = (value: string) => fireEvent.input(field(), { target: { value } });
  const openAxis = async () => {
    await press("Revolve");
    await press("Section · Rectangle");
  };
  return { open, editor, ui, view, press, openAxis, field, fill, submit };
}

test("refuses an invalid angle, previews exact geometry, commits once and reopens the angle", async () => {
  const { open, editor, ui, press, openAxis, field, fill, submit } = await start();
  await openAxis();
  await press("Construction line 1");
  fill("0");
  await editor.updateComplete;
  submit();
  await waitFor(() => expect(ui.getByRole("alert", { hidden: true }).getAttribute("data-error")).toBe("angle"));
  expect(open.shown.canUndo).toBe(false);
  fill("120");
  await editor.updateComplete;
  await waitFor(() => expect(editor.viewBodies).toHaveLength(1));
  expect(open.drawing.bodies).toEqual([]);
  submit();
  await waitFor(() => expect(open.shown.view?.bodies).toEqual([`${open.shown.state.design.steps.at(-1)?.id}/1`]));
  expect(open.shown.state.design.steps).toHaveLength(2);
  await press("Revolve 1");
  expect(field().value).toBe("120 deg");
  fill("60");
  fireEvent.keyDown(field(), { key: "Escape" });
  await editor.updateComplete;
  await press("Revolve 1");
  expect(field().value).toBe("120 deg");
  fireEvent.keyDown(field(), { key: "Escape" });
  await editor.updateComplete;
  await press("Undo");
  await waitFor(() => expect(open.shown.state.design.steps).toHaveLength(1));
  expect(open.shown.state.design.steps[0]).toEqual(sketch);
});

test("refuses a crossing axis, keeps history unchanged, then chooses another axis", async () => {
  const { open, editor, ui, press, openAxis, submit } = await start();
  await openAxis();
  await press("Construction line 2");
  await waitFor(() => expect(ui.getByRole("alert", { hidden: true }).getAttribute("data-error")).toBe("axis"));
  submit();
  await editor.updateComplete;
  expect(open.shown.canUndo).toBe(false);
  await waitFor(() =>
    expect(
      ui.getByRole<HTMLButtonElement>("button", { name: "Change axis: Construction line 2", hidden: true }).disabled,
    ).toBe(false),
  );
  await press("Change axis: Construction line 2");
  await press("Construction line 1");
  await waitFor(() => expect(editor.viewBodies).toHaveLength(1));
  await press("Cancel Revolve");
  expect(open.shown.canUndo).toBe(false);
});

test("replaces the old body in the preview and updates the original step rather than adding another", async () => {
  const { open, editor, press, openAxis, fill, submit } = await start();
  await openAxis();
  await press("Construction line 1");
  submit();
  await waitFor(() => expect(open.shown.view?.bodies).toHaveLength(1));
  await waitFor(() => expect(!!editor.querySelector("#cad-revolve-angle")).toBe(false));
  const original = open.shown.state.design.steps.at(-1);
  await press("Revolve 1");
  fill("360");
  await editor.updateComplete;
  await waitFor(() => expect(editor.viewBodies[0]?.translucent).toBe(true));
  expect(editor.viewBodies).toHaveLength(1);
  submit();
  await waitFor(() => expect(!!editor.querySelector("#cad-revolve-angle")).toBe(false));
  expect(open.shown.state.design.steps).toHaveLength(2);
  expect(open.shown.state.design.steps.at(-1)).toMatchObject({ id: original?.id, input: { angle: "360 deg" } });
  open.undo();
  await waitFor(() => expect(open.shown.state.design.steps.at(-1)).toEqual(original));
});

test("a late preview and a cancelled commit cannot reopen the tool or edit the design", async () => {
  const { open, editor, press, openAxis, field, submit, ui } = await start();
  const pending = Promise.withResolvers<Drawn | undefined>();
  const original = open.previewRevolve.bind(open);
  let result: Drawn | undefined;
  const receive = Promise.withResolvers<void>();
  spyOn(open, "previewRevolve").mockImplementation(async (...given) => {
    result = await original(...given);
    receive.resolve();
    return pending.promise;
  });
  await openAxis();
  await press("Construction line 1");
  await receive.promise;
  submit();
  fireEvent.keyDown(field(), { key: "Escape" });
  pending.resolve(result);
  await editor.updateComplete;
  expect(ui.queryByRole("form", { name: "Revolve", hidden: true })).toBeNull();
  expect(open.shown.canUndo).toBe(false);
  expect(editor.viewBodies).toEqual([]);
});

test("selects the profile and axis on the sketch sheet and restores a formula when pointer capture is lost", async () => {
  const { open, editor, ui, press, field, fill } = await start();
  function clickSheet(x: number, y: number) {
    const sheet = ui.getByRole("img", { name: "XY sketch canvas", hidden: true });
    const area = sheet.getAttribute("viewBox")?.split(" ").map(Number) ?? [];
    const [left = 0, top = 0, width = 1, height = 1] = area;
    sheet.getBoundingClientRect = () => new DOMRect(0, 0, width * 20, height * 20);
    fireEvent.click(sheet, { clientX: (x - left) * 20, clientY: (-y - top) * 20 });
  }
  await press("Revolve");
  clickSheet(7, 3);
  await editor.updateComplete;
  clickSheet(0, 3);
  await editor.updateComplete;
  fill("180 deg / 2");
  await editor.updateComplete;
  const handle = ui.getByRole<HTMLButtonElement>("button", { name: "Revolve angle handle", hidden: true });
  const x = Number.parseFloat(handle.style.left);
  const y = Number.parseFloat(handle.style.top);
  spyOn(handle, "setPointerCapture").mockImplementation(() => undefined);
  const at = { clientX: x, clientY: y, button: 0, pointerId: 1 };
  fireEvent.pointerDown(handle, at);
  fireEvent.pointerMove(handle, { ...at, clientX: x - 40, clientY: y + 60 });
  await editor.updateComplete;
  expect(Number.parseFloat(field().value)).toBeGreaterThan(90);
  expect(open.shown.canUndo).toBe(false);
  fireEvent.pointerCancel(handle, at);
  await editor.updateComplete;
  expect(field().value).toBe("180 deg / 2");
  fireEvent.pointerDown(handle, at);
  fireEvent.pointerUp(handle, at);
  expect(open.shown.canUndo).toBe(false);
  fireEvent.pointerDown(handle, at);
  fireEvent.pointerUp(handle, { ...at, clientX: x - 50, clientY: y + 65 });
  await waitFor(() => expect(open.shown.state.design.steps).toHaveLength(2));
  expect(Number.parseFloat(String(open.shown.state.design.steps[1]?.input["angle"]))).toBeGreaterThan(90);
});

test("a refused save stays in the angle card and can be retried without adding two steps", async () => {
  const { open, editor, ui, press, openAxis, submit } = await start();
  await openAxis();
  await press("Construction line 1");
  const run = spyOn(open, "run").mockResolvedValueOnce(undefined);
  submit();
  submit();
  await editor.updateComplete;
  await waitFor(() => expect(ui.getByRole("alert", { hidden: true }).getAttribute("data-error")).toBe("not-saved"));
  expect(run).toHaveBeenCalledTimes(1);
  expect(open.shown.canUndo).toBe(false);
  submit();
  await waitFor(() => expect(open.shown.state.design.steps).toHaveLength(2));
  expect(run).toHaveBeenCalledTimes(2);
});

test("chooses a named straight model edge through the design tree", async () => {
  const { open, editor, press, openAxis, submit, ui } = await start([sketch, pad]);
  open.drawing.selection.request("face");
  await openAxis();
  await press("Model edge");
  await press("Expand Body 1");
  await press("Expand Bottom face");
  await press("Left bottom edge");
  expect(ui.getByRole("button", { name: "Change axis: Straight model edge", hidden: true })).toBeTruthy();
  await waitFor(() => expect(editor.viewBodies).toHaveLength(2));
  submit();
  await waitFor(() => expect(open.shown.state.design.steps.at(-1)?.input["axis"]).toMatchObject({ kind: "edge" }));
});

test("routes a viewport click to the axis tool instead of the current inspection filter", async () => {
  const { open, editor, press, openAxis, ui, view } = await start([sketch, pad]);
  open.drawing.selection.request("face");
  await openAxis();
  await press("Model edge");
  const sight = view.sight;
  const model = open.drawing.selection.models[0];
  const hit = model?.parts?.lines.curves.find((curve) => curve?.kind === "line");
  if (!sight || hit?.kind !== "line") throw new Error("Expected an exact edge in the view");
  const [x, y] = sight.place([
    (hit.from[0] + hit.to[0]) / 2,
    (hit.from[1] + hit.to[1]) / 2,
    (hit.from[2] + hit.to[2]) / 2,
  ]);
  view.dispatchEvent(
    new CustomEvent("viewport-click", {
      bubbles: true,
      detail: { x, y, pointer: "mouse", count: 1, isShift: false },
    }),
  );
  await editor.updateComplete;
  expect(ui.queryByLabelText("Angle")).not.toBeNull();
  expect(open.drawing.selection.picked).toHaveLength(0);
});

test("an empty design and an open profile give guidance rather than starting a preview", async () => {
  const empty = await start([]);
  await empty.press("Revolve");
  expect(empty.ui.getByText("Make a closed sketch first.")).toBeTruthy();
  await empty.press("Cancel Revolve");
  empty.editor.remove();
  const open = {
    ...sketch,
    name: "Open path",
    version: 4,
    input: {
      shape: "line",
      plane: "xy",
      x: "0 mm",
      y: "0 mm",
      segments: [{ id: "line", length: "12 mm", angle: "0 deg" }],
    },
  };
  const chain = await start([open]);
  await chain.press("Revolve");
  expect(chain.ui.getByRole("alert", { hidden: true })).toBeTruthy();
  expect(chain.open.shown.canUndo).toBe(false);
});

test("rejects a foreign step and encodes the user's angle without changing authored axis identity", async () => {
  const { open } = await start();
  expect(existingRevolve(open, sketch)).toBeUndefined();
  const draft = {
    open,
    base: open.shown.state,
    phase: "angle",
    text: "90",
    profile: { step: sketch, shape: { shape: "circle", plane: "xy", x: 5, y: 0, diameter: 4 } },
    axis: { label: "line", reference: { kind: "item", step: sketch.id, item: "axis" } },
  } as const satisfies AngleDraft;
  expect(sketchAxes(draft.profile)).toEqual([]);
  expect(angleOf(draft)).toBe(90);
  expect(revolveInput(draft)).toEqual({
    profile: { kind: "step", step: sketch.id },
    axis: draft.axis.reference,
    angle: "90 deg",
  });
});
