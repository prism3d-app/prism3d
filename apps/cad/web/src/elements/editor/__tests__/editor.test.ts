import { expect, test } from "bun:test";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import { OtherEngine, slotted, types } from "../../../build/__tests__/steps";
import { type Design, EMPTY_DESIGN } from "../../../design/design";
import { freshStorage } from "../../../drafts/__tests__/fresh";
import { EngineFailure } from "../../../engine/engine";
import { type Given, LocalWorker } from "../../../open/__tests__/workers";
import { OpenDesign } from "../../../open/open-design";
import type { SavedDesign } from "../../../open/saved-design";
import { forged } from "../../../package/__tests__/fixtures";
import { writePackage } from "../../../package/package";
import { element } from "../editor";

customElements.get("cad-editor") ?? customElements.define("cad-editor", element);

const withEngine: Given = { types, start: async () => new OtherEngine() };

async function edit(design: Design | Blob, given = withEngine, saved?: SavedDesign, profile?: string) {
  const opened = new OpenDesign("Bracket", design, { saved, profile }, () => new LocalWorker(given));
  const editor = new element();
  editor.design = opened;
  document.body.append(editor);
  await waitFor(() => expect(opened.shown.isBuilding).toBe(false));
  await editor.updateComplete;
  return { opened, editor, view: within(editor) };
}

const panelIn = (view: ReturnType<typeof within>) => view.queryByRole("complementary", { name: "Steps" });

const saveStatus = (view: ReturnType<typeof within>) =>
  within(view.getByRole("banner")).getByRole("status").textContent;

test("an empty design has nothing to undo, no sizes, no steps and no bodies", async () => {
  const { editor, view } = await edit(EMPTY_DESIGN);
  expect(view.getByText("Bracket")).toBeTruthy();
  for (const name of ["Undo", "Redo"]) expect(view.getByRole("button", { name }).hasAttribute("disabled")).toBe(true);
  fireEvent.click(view.getByRole("button", { name: "Manage sizes" }));
  await editor.updateComplete;
  for (const empty of ["No sizes yet.", "No steps yet", "0 bodies"]) expect(view.getByText(empty)).toBeTruthy();
  expect(view.queryByRole("alert")).toBeNull();
});

test("the panel lists the steps in order and the bodies by name, beside Sizes", async () => {
  const { editor, view } = await edit({ ...slotted, bodies: [{ id: "s_plate/1", name: "Plate" }] });
  const rows = within(view.getByRole("complementary", { name: "Steps" }))
    .getAllByRole("listitem")
    .map((row) => row.textContent?.replaceAll(/\s+/g, " ").trim());
  expect(rows).toEqual(["01 s_base", "02 s_plate", "03 s_line", "04 s_slot", "Plate"]);
  fireEvent.click(view.getByRole("button", { name: "Manage sizes" }));
  await editor.updateComplete;
  expect(
    within(view.getByRole("region", { name: "Sizes" }))
      .getAllByRole("listitem")
      .map((row) => row.textContent?.trim()),
  ).toEqual(["width · 40 mm", "slot · 15 mm"]);
  expect(view.getByText("1 body")).toBeTruthy();
});

test("Undo and Redo follow the design", async () => {
  const { opened, editor, view } = await edit(slotted);
  fireEvent.click(view.getByRole("button", { name: "Manage sizes" }));
  await editor.updateComplete;
  await opened.run({ type: "parameter.change", parameter: "p_slot", value: "20 mm" });
  await waitFor(() => expect(view.getByText("slot · 20 mm")).toBeTruthy());
  fireEvent.click(view.getByRole("button", { name: "Undo" }));
  await waitFor(() => expect(view.getByText("slot · 15 mm")).toBeTruthy());
  fireEvent.click(view.getByRole("button", { name: "Redo" }));
  await waitFor(() => expect(view.getByText("slot · 20 mm")).toBeTruthy());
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

const needing = (...newer: readonly string[]) =>
  writePackage({
    design: {
      ...slotted,
      steps: slotted.steps.map((step) => (newer.includes(step.id) ? { ...step, version: 9 } : step)),
    },
  });

test.each([
  [["s_slot"], /the s_slot step/],
  [["s_plate", "s_slot"], /2 of its steps/],
])("a design that needs a newer version for %p can only be viewed", async (newer, reason) => {
  const file = await needing(...newer);
  if (!file) throw new Error("Too large");
  const { editor, view } = await edit(file);
  await waitFor(() => expect(view.getByRole("note")).toBeTruthy());
  expect(within(view.getByRole("note")).getByText(reason)).toBeTruthy();
  expect(view.getByText("View only")).toBeTruthy();
  expect(view.getByText("From this device")).toBeTruthy();
  expect(view.queryByRole("button", { name: "Undo" })).toBeNull();
  fireEvent.click(view.getByRole("button", { name: "Manage sizes" }));
  await editor.updateComplete;
  expect(view.getByText("slot · 15 mm")).toBeTruthy();
  expect(view.queryByRole("button", { name: "Add size" })).toBeNull();
});

test("a newer format does not claim that the design has no steps", async () => {
  const { view } = await edit(
    await forged({ "design.json": JSON.stringify({ format: "prism3d.design", version: 2 }) }),
  );
  await waitFor(() => expect(view.getByRole("note")).toBeTruthy());
  expect(view.queryByText("No steps yet")).toBeNull();
  expect(view.getByText("0 bodies")).toBeTruthy();
});

test("a design from Library shows its project and revision, and is not saved once it is changed", async () => {
  const saved = {
    projectId: "p1",
    projectTitle: "Weather station",
    fileId: "f1",
    revisionId: "r3",
    revision: 3,
    fileName: "Bracket.cad",
  };
  const { opened, view } = await edit(slotted, withEngine, saved);
  expect(view.getByText("Weather station / Revision 3")).toBeTruthy();
  expect(saveStatus(view)).toBe("Saved to Library");
  await opened.run({ type: "parameter.change", parameter: "p_slot", value: "20 mm" });
  await waitFor(() => expect(saveStatus(view)).toBe("Unsaved changes"));
});

test("Save revision waits for a change, and a branch says where it is from", async () => {
  freshStorage();
  const saved = {
    projectId: "p1",
    projectTitle: "Weather station",
    fileId: "f1",
    revisionId: "r3",
    fileName: "Bracket.cad",
  };
  const { opened, editor, view } = await edit(slotted, withEngine, { ...saved, revision: 3 }, "maker");
  editor.canSave = true;
  await editor.updateComplete;
  const save = () => view.getByRole("button", { name: "Save revision" });
  expect(save().hasAttribute("disabled")).toBe(true);
  await opened.run({ type: "parameter.change", parameter: "p_slot", value: "20 mm" });
  await waitFor(() => expect(save().hasAttribute("disabled")).toBe(false));
  opened.setSaved({ ...saved, revision: 5, branchedFrom: 3 }, (await opened.pack()) ?? new Blob());
  await waitFor(() => expect(saveStatus(view)).toBe("Branch saved"));
  expect(view.getByText("Weather station / Revision 5 · Branched from revision 3")).toBeTruthy();
  expect(save().hasAttribute("disabled")).toBe(true);
});

test("Save is there for a design that is not in Library, when there is a Library to save to", async () => {
  freshStorage();
  const { opened, editor, view } = await edit(slotted, withEngine, undefined, "maker");
  const save = () => view.queryByRole("button", { name: "Save" });
  expect(save()).toBeNull();
  editor.canSave = true;
  await editor.updateComplete;
  let asked = 0;
  document.body.addEventListener("cad-save", () => {
    asked += 1;
  });
  fireEvent.click(view.getByRole("button", { name: "Save" }));
  expect(asked).toBe(1);
  const saved = { projectId: "p1", projectTitle: "Weather station", fileId: "f1", revisionId: "r1", revision: 1 };
  opened.setSaved({ ...saved, fileName: "Case.cad" }, (await opened.pack()) ?? new Blob());
  await waitFor(() => expect(view.getByText("Weather station / Revision 1")).toBeTruthy());
  expect([save(), saveStatus(view)]).toEqual([null, "Saved to Library"]);
  expect(view.getByText("Case")).toBeTruthy();
});

test("a design that can only be viewed has no Save", async () => {
  const { editor, view } = await edit((await needing("s_slot")) ?? new Blob());
  editor.canSave = true;
  await editor.updateComplete;
  expect(view.queryByRole("button", { name: "Save" })).toBeNull();
});

test("a design whose changes the browser cannot keep says so", async () => {
  const keep = () => Promise.reject(new Error("Full"));
  const opened = new OpenDesign(
    "Bracket",
    slotted,
    { profile: "maker" },
    () => new LocalWorker({ ...withEngine, keep }),
  );
  const editor = Object.assign(new element(), { design: opened });
  document.body.append(editor);
  const view = within(editor);
  await waitFor(() => expect(opened.shown.isBuilding).toBe(false));
  expect(view.getByText("Only in this browser")).toBeTruthy();
  await opened.run({ type: "parameter.change", parameter: "p_slot", value: "20 mm" });
  expect(await view.findByRole("alert")).toBeTruthy();
  expect(view.getByText("Only in this tab")).toBeTruthy();
  opened.close();
});
