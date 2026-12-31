import { afterAll, afterEach, beforeEach, expect, jest, test } from "bun:test";
import { configure, fireEvent, waitFor, within } from "@testing-library/dom";
import { OtherEngine, slotted, types } from "../../../build/__tests__/steps";
import { EMPTY_DESIGN } from "../../../design/design";
import { type Engine, EngineFailure } from "../../../engine/engine";
import { LocalWorker } from "../../../open/__tests__/workers";
import { OpenDesign } from "../../../open/open-design";
import { element } from "../editor";

customElements.get("cad-editor") ?? customElements.define("cad-editor", element);

// Not the second that the editor waits.
configure({ asyncUtilTimeout: 900 });
afterAll(() => configure({ asyncUtilTimeout: 1000 }));

const { setTimeout: later } = globalThis;
/** Lets the second pass after which a rebuild is slow. */
let wait: (() => void)[];

beforeEach(() => {
  wait = [];
  const delay = (act: () => void, time = 0) => {
    if (time === 1000) wait.push(act);
    return later(time === 1000 ? () => undefined : act, time);
  };
  Object.assign(globalThis, { setTimeout: delay });
});

afterEach(() => {
  Object.assign(globalThis, { setTimeout: later });
  document.body.replaceChildren();
});

const slot = (value: string) => ({ type: "parameter.change", parameter: "p_slot", value });

/** Engines are handed out by the test, so a rebuild takes as long as it wants. */
async function edit(source = slotted) {
  const engines: PromiseWithResolvers<Engine>[] = [];
  const start = () => {
    const engine = Promise.withResolvers<Engine>();
    engines.push(engine);
    return engine.promise;
  };
  const design = new OpenDesign("Bracket", source, {}, () => new LocalWorker({ types, start }));
  const editor = Object.assign(new element(), { design });
  document.body.append(editor);
  await design.opened;
  await editor.updateComplete;
  const view = within(editor);
  return { design, editor, view, engine: (at = 0) => engines[at], card: () => view.queryByLabelText("Update") };
}

async function slow() {
  await waitFor(() => expect(wait.length).toBeGreaterThan(0));
  for (const act of wait) act();
}

test("a quick rebuild says nothing, and one that takes long says how far it is", async () => {
  const { design, view, engine, card } = await edit();
  expect(card()).toBeNull();
  await slow();
  await view.findByRole("heading", { name: "Updating, step 1 of 4" });
  expect(view.getByRole("progressbar", { name: "Updating" }).getAttribute("max")).toBe("4");
  expect(view.getByRole("link", { name: "Help" }).getAttribute("href")).toBe("/help/cad/updating");
  expect(view.getByText("0 bodies")).toBeTruthy();
  // There is nothing to put back.
  expect(within(card() ?? document.body).queryAllByRole("button")).toHaveLength(1);
  engine()?.resolve(new OtherEngine());
  await waitFor(() => expect(view.queryAllByLabelText("Update")).toHaveLength(0));
  expect(view.getByText("1 body")).toBeTruthy();
  design.close();
});

test("the step that is being built is shown", async () => {
  const { design, editor, view } = await edit();
  await slow();
  Object.defineProperty(design, "shown", { value: { ...design.shown, step: "s_line" } });
  editor.requestUpdate();
  await view.findByRole("heading", { name: "Updating, step 3 of 4" });
  design.close();
});

test("Stop keeps the change and marks the model out of date until Update", async () => {
  const { design, view, engine, card } = await edit();
  await design.run(slot("20 mm"));
  await slow();
  const stop = await view.findByRole("button", { name: "Stop" });
  stop.focus();
  fireEvent.click(stop);
  await view.findByRole("heading", { name: "Out of date" });
  const update = view.getByRole("button", { name: "Update" });
  await waitFor(() => expect(document.activeElement === update).toBe(true));
  fireEvent.click(view.getByRole("button", { name: "Manage sizes" }));
  await view.findByText("slot · 20 mm");
  fireEvent.click(within(view.getByRole("region", { name: "Sizes" })).getByRole("button", { name: "Close" }));
  engine()?.resolve(new OtherEngine());
  await design.pack();
  update.focus();
  fireEvent.click(update);
  await waitFor(() => expect(view.queryAllByText("1 body")).toHaveLength(1));
  expect(card()).toBeNull();
  await waitFor(() => expect(document.activeElement?.textContent).toBe("CAD"));
  void design.run(slot("22 mm"));
  await waitFor(() => expect(design.shown.isBuilding).toBe(true));
  design.pause();
  await view.findByText("Last built model");
  design.close();
});

test("Undo in the message puts back the last change", async () => {
  const { design, view, card } = await edit();
  await design.run(slot("20 mm"));
  await slow();
  await view.findByRole("button", { name: "Stop" });
  fireEvent.click(within(card() ?? document.body).getByRole("button", { name: "Undo" }));
  fireEvent.click(view.getByRole("button", { name: "Manage sizes" }));
  await view.findByText("slot · 15 mm");
  design.close();
});

test("without memory it offers to try again, and to undo when there is something to undo", async () => {
  const { design, view, engine } = await edit();
  engine()?.reject(new EngineFailure("memory"));
  const alert = await view.findByRole("alert");
  const buttons = () =>
    within(alert)
      .queryAllByRole("button")
      .map((button) => button.textContent);
  expect(buttons()).toEqual(["Try again"]);
  expect(within(alert).getByText("Changing a size or step also tries again.")).toBeTruthy();
  await design.run(slot("20 mm"));
  engine(1)?.reject(new EngineFailure("memory"));
  const again = await view.findByRole("alert");
  expect(
    within(again)
      .getAllByRole("button")
      .map((button) => button.textContent),
  ).toEqual(["Try again", "Undo"]);
  design.close();
});

test("a worker that broke has nothing to undo", async () => {
  const worker = new LocalWorker({ types, start: async () => new OtherEngine() });
  const design = new OpenDesign("Bracket", slotted, {}, () => worker);
  await design.opened;
  await design.run(slot("20 mm"));
  expect(design.shown.canUndo).toBe(true);
  worker.break();
  expect(design.shown).toMatchObject({ canUndo: false, canRedo: false, stopped: "fault" });
});

test("starting the engine for an empty design is not an update", async () => {
  const { design, editor, view } = await edit(EMPTY_DESIGN);
  await slow();
  await editor.updateComplete;
  expect(view.queryAllByLabelText("Update")).toHaveLength(0);
  const told = jest.fn();
  design.subscribe(told);
  editor.remove();
  design.pause();
  design.pause();
  expect(told).toHaveBeenCalledTimes(1);
  design.close();
});
