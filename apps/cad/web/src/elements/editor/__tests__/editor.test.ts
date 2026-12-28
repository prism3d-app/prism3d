import { expect, test } from "bun:test";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import { OtherEngine, slotted, types } from "../../../build/__tests__/steps";
import { type Design, EMPTY_DESIGN } from "../../../design/design";
import { EngineFailure } from "../../../engine/engine";
import { type Given, LocalWorker } from "../../../open/__tests__/workers";
import { OpenDesign } from "../../../open/open-design";
import { element } from "../editor";

customElements.define("cad-editor", element);

const withEngine: Given = { types, start: async () => new OtherEngine() };

async function edit(design: Design, given = withEngine) {
  const opened = new OpenDesign("Bracket", design, () => new LocalWorker(given));
  const editor = new element();
  editor.design = opened;
  document.body.append(editor);
  await waitFor(() => expect(opened.shown.isBuilding).toBe(false));
  await editor.updateComplete;
  return { opened, editor, view: within(editor) };
}

const panelIn = (view: ReturnType<typeof within>) => view.queryByRole("complementary", { name: "Steps" });

test("an empty design has nothing to undo, no sizes, no steps and no bodies", async () => {
  const { view } = await edit(EMPTY_DESIGN);
  expect(view.getByText("Bracket")).toBeTruthy();
  for (const name of ["Undo", "Redo"]) expect(view.getByRole("button", { name }).hasAttribute("disabled")).toBe(true);
  for (const empty of ["No sizes yet", "No steps yet", "0 bodies"]) expect(view.getByText(empty)).toBeTruthy();
  expect(view.queryByRole("alert")).toBeNull();
});

test("the panel lists the sizes, the steps in order and the bodies by name", async () => {
  const { view } = await edit({ ...slotted, bodies: [{ id: "s_plate/1", name: "Plate" }] });
  const rows = view.getAllByRole("listitem").map((row) => row.textContent?.replaceAll(/\s+/g, " ").trim());
  expect(rows).toEqual(["width 40 mm", "slot 15 mm", "s_base 01", "s_plate 02", "s_line 03", "s_slot 04", "Plate"]);
  expect(view.getByText("1 body")).toBeTruthy();
});

test("Undo and Redo follow the design", async () => {
  const { opened, view } = await edit(slotted);
  await opened.run({ type: "parameter.change", parameter: "p_slot", value: "20 mm" });
  await waitFor(() => expect(view.getByText("20 mm")).toBeTruthy());
  fireEvent.click(view.getByRole("button", { name: "Undo" }));
  await waitFor(() => expect(view.getByText("15 mm")).toBeTruthy());
  fireEvent.click(view.getByRole("button", { name: "Redo" }));
  await waitFor(() => expect(view.getByText("20 mm")).toBeTruthy());
});

test("Shift+H and the button hide and show the panel", async () => {
  const { editor, view } = await edit(EMPTY_DESIGN);
  fireEvent.keyDown(document.body, { key: "H", shiftKey: true });
  await editor.updateComplete;
  expect(panelIn(view)).toBeNull();
  fireEvent.click(view.getByRole("button", { name: "Show steps" }));
  await editor.updateComplete;
  expect(panelIn(view)).not.toBeNull();
});

test("Shift+H is left alone while typing, with another key and after the editor is gone", async () => {
  const { editor, view } = await edit(EMPTY_DESIGN);
  const field = document.createElement("input");
  document.body.append(field);
  fireEvent.keyDown(field, { key: "H", shiftKey: true });
  fireEvent.keyDown(document.body, { key: "H", shiftKey: true, ctrlKey: true });
  fireEvent.keyDown(document.body, { key: "h" });
  editor.remove();
  fireEvent.keyDown(document.body, { key: "H", shiftKey: true });
  document.body.append(editor);
  await editor.updateComplete;
  expect(panelIn(view)).not.toBeNull();
});

test("Try again starts the engine after it ran out of memory", async () => {
  let starts = 0;
  const start = async () => {
    starts += 1;
    if (starts === 1) throw new EngineFailure("memory");
    return new OtherEngine();
  };
  const { view } = await edit(slotted, { types, start });
  fireEvent.click(within(view.getByRole("alert")).getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(view.getByText("1 body")).toBeTruthy());
  expect(view.queryByRole("alert")).toBeNull();
});

test("Open… asks the page to close the design", async () => {
  const { view } = await edit(EMPTY_DESIGN);
  let asked = 0;
  document.body.addEventListener("cad-close", () => {
    asked += 1;
  });
  fireEvent.click(view.getByRole("button", { name: "Open…" }));
  expect(asked).toBe(1);
});

test("shows nothing without a design", async () => {
  const editor = new element();
  document.body.append(editor);
  await editor.updateComplete;
  expect(editor.children).toHaveLength(0);
});
