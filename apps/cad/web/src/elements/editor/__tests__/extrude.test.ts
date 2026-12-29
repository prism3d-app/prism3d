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
import { extrusionGuide } from "../extrude-geometry";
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
  const edgeOn = extrusionGuide({ shape: "rectangle", plane: "xy", x, y, width: 4, height: 5 }, 5, {
    place: ([x, y, z]) => [x, y, z],
    under: () => [0, 0, 0],
    scale: 2,
    toward: [0, 0, 1],
  });
  expect(edgeOn.handle).toEqual({ x: 4, y: 5.5, dx: 0, dy: -1, rate: 0.5 });
});

test("the depth handle previews, commits on release and restores on capture loss", () => {
  const begin = spyOn({ call: () => undefined }, "call");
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
