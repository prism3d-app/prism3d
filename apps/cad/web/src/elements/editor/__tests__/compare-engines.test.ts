import { afterEach, expect, test } from "bun:test";
import { BrowserRuntime } from "@prism3d/shared/runtime";
import { bodyId } from "@prism3d/shared/viewport";
import { ViewportView } from "@prism3d/shared/viewport-view";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import { OtherEngine, slotted, types } from "../../../build/__tests__/steps";
import { LocalWorker } from "../../../open/__tests__/workers";
import { OpenDesign } from "../../../open/open-design";
import { element } from "../editor";
import type { Comparison, EngineComparison, Report } from "../engine-comparison";

customElements.get("cad-editor") ?? customElements.define("cad-editor", element);
customElements.get("viewport-view") ?? customElements.define("viewport-view", ViewportView);
afterEach(() => document.body.replaceChildren());

const adopted = { id: "base@1", title: "Fixture base 1" };
const candidate = { id: "next@3", title: "Fixture alternative 3" };
const preview = [
  {
    id: bodyId("fixture-preview"),
    geometry: { points: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]) },
  },
];

function compared(
  compatible: boolean,
  adopt: () => Promise<Awaited<ReturnType<Extract<Comparison, { ok: true }>["adopt"]>>>,
) {
  const shape = {
    bounds: [
      { min: 0, max: 2 },
      { min: 0, max: 4 },
      { min: 0, max: 6 },
    ],
    faces: 4,
    components: 1,
    defects: [],
    volumeMm3: 8,
    volumeErrorMm3: 0,
    euler: 2,
  };
  const report: Report = {
    ok: true,
    compatible,
    changes: [{ id: "body", changed: true, from: shape, to: shape, lowerMm: 0, upperMm: 0.001, compatible }],
    cost: { adoptedBytes: 12, candidateBytes: 12, candidateMs: 1 },
  };
  return { report: { ok: true as const, current: () => report, adopt }, preview };
}

async function open(compare?: EngineComparison["compare"]) {
  const design = new OpenDesign(
    "Bracket",
    slotted,
    {},
    () =>
      new LocalWorker({
        types,
        start: async () => new OtherEngine(),
      }),
  );
  const editor = new element();
  const viewport = new ViewportView();
  editor.runtime = new BrowserRuntime({
    installed: [{ id: "host", apiBase: "/api/" }],
    placeElement: async () => viewport,
  });
  const grant = new AbortController();
  if (compare) {
    editor.engineComparison = {
      choices: () => ({
        capability: "Combining shapes",
        current: adopted,
        options: [adopted, candidate],
        lifetime: grant.signal,
      }),
      compare,
    };
  }
  editor.design = design;
  document.body.append(editor);
  await waitFor(() => expect(design.shown.view?.number).toBe(design.shown.state.number));
  const view = within(editor);
  const more = view.getByRole("button", { name: "More" });
  fireEvent.click(more);
  await editor.updateComplete;
  fireEvent.keyDown(view.getByRole("menu", { name: "File actions" }), { key: "ArrowDown" });
  const engines = async () => {
    fireEvent.click(view.getByRole("menuitem", { name: "Engines…" }));
    await editor.updateComplete;
    fireEvent.click(view.getByRole("button", { name: candidate.title }));
    await editor.updateComplete;
  };
  return { editor, design, grant, view, more, engines, viewport };
}

test("ordinary CAD exposes no engines menu item", async () => {
  const { design, view } = await open();
  expect(view.queryByRole("menuitem", { name: "Engines…" })).toBeNull();
  design.close();
});

test("unavailable fixture metadata leaves the menu closed and focus on More", async () => {
  const { editor, design, view, more } = await open(async () => compared(true, async () => undefined));
  editor.engineComparison = {
    choices: () => undefined,
    compare: async () => compared(true, async () => undefined),
  };
  await editor.updateComplete;
  fireEvent.click(view.getByRole("menuitem", { name: "Engines…" }));
  await editor.updateComplete;
  expect(view.queryByRole("complementary", { name: "Engines" })).toBeNull();
  expect(document.activeElement).toBe(more);
  design.close();
});

test("a compatible result previews independently and requires one explicit edit", async () => {
  let adoptedCount = 0;
  const { editor, design, view, more, engines, viewport } = await open(async (design) =>
    compared(true, async () => {
      adoptedCount += 1;
      return design.run({ type: "parameter.change", parameter: "p_slot", value: "20 mm" });
    }),
  );
  const before = design.shown.state.number;
  await engines();
  const use = await view.findByRole("button", { name: "Use new engine" });
  expect(design.shown.state.number).toBe(before);
  expect(editor.viewBodies).toEqual(preview);
  const panel = view.getByRole("complementary", { name: "Compare engines" });
  Object.defineProperty(panel, "offsetWidth", { value: 200 });
  editor.requestUpdate();
  await editor.updateComplete;
  expect(viewport.bodies).toEqual(preview);
  expect(viewport.insets.right).toBe(200);
  fireEvent.click(view.getByRole("button", { name: "Current" }));
  await editor.updateComplete;
  expect(editor.showingEnginePreview).toBe(false);
  expect(viewport.bodies.filter(({ geometry }) => !geometry.lines)).toEqual([...design.drawing.bodies]);
  fireEvent.keyDown(view.getByRole("button", { name: "Current" }), { key: "ArrowRight" });
  await editor.updateComplete;
  expect(editor.showingEnginePreview).toBe(true);
  fireEvent.click(use);
  await waitFor(() => expect(Boolean(view.queryByRole("complementary", { name: "Compare engines" }))).toBe(false));
  expect(design.shown.state.number).toBe(before + 1);
  expect(document.activeElement).toBe(more);
  expect(adoptedCount).toBe(1);
  expect(viewport.insets.right).toBeUndefined();
  design.close();
});

test("a refused comparison keeps the design and grant loss removes the panel", async () => {
  const { editor, design, grant, view, engines } = await open(async () =>
    compared(false, async () => {
      throw new Error("Incompatible result was submitted");
    }),
  );
  await engines();
  const use = await view.findByRole<HTMLButtonElement>("button", { name: "Use new engine" });
  expect(use.disabled).toBe(true);
  fireEvent.click(view.getByRole("button", { name: "Keep current" }));
  await editor.updateComplete;
  expect(view.getByRole("heading", { name: "Engines" })).toBeTruthy();
  fireEvent.click(view.getByRole("button", { name: candidate.title }));
  await view.findByRole("heading", { name: "Compare engines" });
  grant.abort();
  await editor.updateComplete;
  expect(view.queryByRole("complementary", { name: "Compare engines" })).toBeNull();
  expect(editor.showingEnginePreview).toBe(false);
  expect(design.shown.state.design).toEqual(slotted);
  design.close();
});

test("cancel and an intervening edit ignore late fixture results and restore the current design", async () => {
  const late = Promise.withResolvers<Awaited<ReturnType<EngineComparison["compare"]>>>();
  const signals: AbortSignal[] = [];
  const { editor, design, view, more, engines } = await open(async (_design, _choices, _build, signal) => {
    signals.push(signal);
    return late.promise;
  });
  await engines();
  fireEvent.click(view.getByRole("button", { name: "Cancel" }));
  await editor.updateComplete;
  expect(signals[0]?.aborted).toBe(true);
  fireEvent.click(view.getByRole("button", { name: candidate.title }));
  await editor.updateComplete;
  await design.run({ type: "parameter.change", parameter: "p_slot", value: "20 mm" });
  expect(signals[1]?.aborted).toBe(true);
  late.resolve(compared(true, async () => undefined));
  await view.findByRole("alert");
  expect(view.queryByRole("button", { name: "Use new engine" })).toBeNull();
  fireEvent.keyDown(document.body, { key: "Escape" });
  await editor.updateComplete;
  expect(document.activeElement).toBe(more);
  expect(editor.showingEnginePreview).toBe(false);
  design.close();
});

test("a missing or withdrawn reference result can be dismissed and a failed adoption can be retried", async () => {
  let runs = 0;
  const { design, view, engines, editor } = await open(async () => {
    runs += 1;
    switch (runs) {
      case 1:
        return { report: { ok: false, reason: "missing-reference", inputId: "operand", reference: "side/edge" } };
      case 2:
        return { report: { ok: false, reason: "withdrawn" } };
      default:
        return compared(true, async () => undefined);
    }
  });
  await engines();
  expect(await view.findByRole("alert")).toBeTruthy();
  expect(view.getByText("Required reference: side/edge")).toBeTruthy();
  fireEvent.click(view.getByRole("button", { name: "Try again" }));
  fireEvent.click(await view.findByRole("button", { name: "Choose another" }));
  await editor.updateComplete;
  fireEvent.click(view.getByRole("button", { name: candidate.title }));
  fireEvent.click(await view.findByRole("button", { name: "Use new engine" }));
  expect(await view.findByRole("alert")).toBeTruthy();
  expect(view.queryByRole("button", { name: "Use new engine" })).toBeNull();
  expect(design.shown.state.design).toEqual(slotted);
  design.close();
});
