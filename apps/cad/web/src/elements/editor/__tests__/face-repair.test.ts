import { afterEach, expect, spyOn, test } from "bun:test";
import { BrowserRuntime } from "@prism3d/shared/runtime";
import { ViewportView } from "@prism3d/shared/viewport-view";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import { kinds, OtherEngine, raised, sketched } from "../../../build/__tests__/steps";
import { buildStep } from "../../../build/build-step";
import { EMPTY_DESIGN, type Step } from "../../../design/design";
import { StepTypes } from "../../../design/step-types";
import { LocalWorker } from "../../../open/__tests__/workers";
import { Editing } from "../../../open/editing";
import { OpenDesign } from "../../../open/open-design";
import { element } from "../editor";

customElements.get("viewport-view") ?? customElements.define("viewport-view", ViewportView);
customElements.get("cad-editor") ?? customElements.define("cad-editor", element);

const locate = buildStep({
  type: "locate",
  version: 1,
  fields: { on: { kind: "reference", to: ["face"] }, keep: { kind: "flag" } },
  run: ({ on }, site) => {
    site.find(on);
    return {};
  },
});
const types = new StepTypes([...kinds, locate]);
const step = (on: string): Step => ({
  id: "s_mount",
  type: "locate",
  version: 1,
  name: "Mount",
  enabled: true,
  madeBy: "person",
  input: { on: { kind: "face", face: on }, keep: true },
});

afterEach(() => document.body.replaceChildren());

async function broken() {
  const view = new ViewportView();
  const runtime = new BrowserRuntime({ installed: [{ id: "host", apiBase: "/api/" }], placeElement: async () => view });
  const editing = new Editing(runtime);
  const design = new OpenDesign(
    "Bracket",
    {
      ...EMPTY_DESIGN,
      steps: [sketched("s_base", "0 mm", "30 mm"), raised("s_plate", "s_base", "10 mm"), step("s_plate/end")],
      bodies: [{ id: "s_plate/1", name: "Plate" }],
    },
    { editing },
    () => new LocalWorker({ types, start: async () => new OtherEngine() }),
  );
  await waitFor(() => expect(design.drawing.bodies).toHaveLength(1));
  await design.run({ type: "step.change", step: "s_mount", input: step("s_plate/side/gone").input });
  await waitFor(() => expect(design.shown.failures.get("s_mount")).toEqual({ reason: "missing", field: "input.on" }));
  const editor = Object.assign(new element(), { runtime, design });
  document.body.append(editor);
  const page = within(editor);
  const choose = async () => fireEvent.click(await page.findByRole("button", { name: "Choose face" }));
  const cancel = async () => fireEvent.click(await page.findByRole("button", { name: "Cancel" }));
  const active = () => editor.drawing !== design.drawing;
  return { editor, design, editing, view, page, choose, cancel, active };
}

test("Cancel and Escape restore the last good drawing and leave the repair out of history", async () => {
  const { editor, design, view, page, choose, cancel, active } = await broken();
  const before = design.shown.state;
  await waitFor(() => expect(view.bodies.some(({ geometry }) => geometry.lines)).toBe(true));
  const normal = view.bodies;
  for (const stop of [cancel, async () => fireEvent.keyDown(editor, { key: "Escape" })]) {
    await choose();
    await waitFor(() => expect(active()).toBe(true));
    expect(editor.drawing?.bodies).toBe(view.bodies);
    expect(view.boxSelection).toBe(false);
    expect(document.activeElement).toBe(page.getByRole("button", { name: "Cancel" }));
    await stop();
    await waitFor(() => expect(view.bodies).toEqual(normal));
    expect(editor.drawing).toBe(design.drawing);
    expect(document.activeElement).toBe(page.getByRole("button", { name: "Choose face" }));
    expect(design.shown.state).toBe(before);
  }
  design.close();
});

test("a new design state cancels choosing and brings back the last good drawing", async () => {
  const { editor, design, view, choose, active } = await broken();
  await choose();
  await waitFor(() => expect(active()).toBe(true));
  const before = design.shown.state.number;
  await design.run({ type: "step.change", step: "s_mount", name: "Mount again" });
  await waitFor(() => expect(active()).toBe(false));
  expect(view.bodies.filter(({ geometry }) => !geometry.lines)).toEqual([...design.drawing.bodies]);
  expect(design.shown.state.number).toBe(before + 1);
  await within(editor).findByRole("button", { name: "Choose face" });
  design.close();
});

test("an earlier preview response cannot bring back a canceled choice", async () => {
  const { editor, design, choose, cancel, active } = await broken();
  const packet = await design.prepareFaceRepair(design.shown.state.number);
  const delayed = Promise.withResolvers<Awaited<ReturnType<OpenDesign["prepareFaceRepair"]>>>();
  const prepare = spyOn(design, "prepareFaceRepair").mockReturnValueOnce(delayed.promise);
  try {
    await choose();
    await cancel();
    delayed.resolve(packet);
    await delayed.promise;
    await editor.updateComplete;
    expect(active()).toBe(false);
  } finally {
    prepare.mockRestore();
    design.close();
  }
});

test("report a refused replacement and allow another flat face through the Bodies list", async () => {
  const { editor, design, page, choose, active } = await broken();
  const before = design.shown.state.number;
  await choose();
  await waitFor(() => expect(active()).toBe(true));
  const press = (name: string) => fireEvent.click(page.getByRole("button", { name, hidden: true }));
  press("Expand Plate");
  await editor.updateComplete;
  const replace = spyOn(design, "replaceFace").mockResolvedValueOnce({
    ok: false,
    refusal: { code: "invalid", field: "face" },
  });
  try {
    press("Bottom face");
    await page.findByRole("alert");
    expect(active()).toBe(true);
    expect(design.shown.state.number).toBe(before);
    press("Top face");
    await waitFor(() => expect(design.shown.failures.size).toBe(0));
    expect(design.shown.state.number).toBe(before + 1);
    expect(design.shown.state.design.steps.at(-1)?.input).toEqual(step("s_plate/end").input);
    expect(active()).toBe(false);
  } finally {
    replace.mockRestore();
    design.close();
  }
});

test("a read-only design with the same failure cannot start choosing", async () => {
  const { editor, design, editing, page } = await broken();
  Object.defineProperty(editing, "readOnly", { value: { holder: { by: "other", isSelf: false } } });
  editor.requestUpdate();
  await editor.updateComplete;
  expect(page.queryByRole("button", { name: "Choose face" })).toBeNull();
  design.close();
});

test("a refused preview leaves the previous model and lets the person retry", async () => {
  const { design, view, page, choose, active } = await broken();
  const prepare = spyOn(design, "prepareFaceRepair").mockResolvedValueOnce(undefined);
  try {
    await waitFor(() => expect(view.bodies.some(({ geometry }) => geometry.lines)).toBe(true));
    const normal = view.bodies;
    await choose();
    const failed = page.getByRole("status", { name: "Failed step" });
    await within(failed).findByRole("alert");
    expect(view.bodies).toBe(normal);
    expect(active()).toBe(false);
    await choose();
    await waitFor(() => expect(active()).toBe(true));
  } finally {
    prepare.mockRestore();
    design.close();
  }
});
