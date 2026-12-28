import { afterEach, expect, spyOn, test } from "bun:test";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import { OtherEngine, raised, sketched, types } from "../../../build/__tests__/steps";
import { EMPTY_DESIGN } from "../../../design/design";
import { LocalWorker } from "../../../open/__tests__/workers";
import { OpenDesign } from "../../../open/open-design";
import { element } from "../editor";

customElements.get("cad-editor") ?? customElements.define("cad-editor", element);

const [caseBody, lidBody] = ["s_case/1", "s_lids/1"];
const caseAndLid = {
  ...EMPTY_DESIGN,
  steps: [sketched("s_base", "0 mm", "1 mm"), raised("s_case", "s_base", "1 mm"), raised("s_lids", "s_base", "2 mm")],
  bodies: [
    { id: caseBody, name: "Case" },
    { id: lidBody, name: "Lid" },
  ],
};

afterEach(() => document.body.replaceChildren());

async function edit() {
  const start = async () => new OtherEngine();
  const design = new OpenDesign("Sensor case", caseAndLid, {}, () => new LocalWorker({ types, start }));
  const editor = Object.assign(new element(), { design });
  document.body.append(editor);
  const page = within(editor);
  await waitFor(() => expect(page.queryAllByText("2 bodies")).toHaveLength(1));
  const button = (name: string) => page.getByRole("button", { name, hidden: true });
  const press = async (name: string) => {
    fireEvent.click(button(name));
    await editor.updateComplete;
  };
  return { design, editor, page, button, press };
}

test("the eye hides and shows one body, and changes nothing in the design", async () => {
  const { design, page, button, press } = await edit();
  const { state } = design.shown;
  const visible = () => design.drawing.bodies.filter((body) => body.visible !== false).map(({ id }) => String(id));
  const eye = button("Hide Lid");
  await press("Hide Lid");
  expect(visible()).toEqual([caseBody]);
  expect(page.getByText("2 bodies · Lid is hidden")).toBeTruthy();
  expect(button("Show Lid")).toBe(eye);
  await press("Hide Case");
  expect(page.getByText("2 bodies · 2 bodies are hidden")).toBeTruthy();
  await press("Show Lid");
  await press("Show Case");
  expect(visible()).toEqual([caseBody, lidBody]);
  expect(page.getByText("2 bodies")).toBeTruthy();
  expect(design.shown.state).toBe(state);
  expect(design.shown.canUndo).toBe(false);
  design.close();
});

test("a body stays hidden after a rebuild and when the editor is opened again", async () => {
  const { design, editor, button, press } = await edit();
  await press("Hide Lid");
  const { input } = raised("s_more", "s_base", "3 mm");
  await design.run({ type: "step.add", step: "extrude", name: "More", input });
  await waitFor(() => expect(design.drawing.bodies).toHaveLength(3));
  editor.remove();
  document.body.append(editor);
  await editor.updateComplete;
  expect(button("Show Lid")).toBeTruthy();
  design.close();
});

test("a body that is not drawn cannot be hidden", async () => {
  const { design, editor, page } = await edit();
  design.drawing.receive({ status: "too-large" });
  editor.requestUpdate();
  await editor.updateComplete;
  expect(page.getByText("Lid")).toBeTruthy();
  expect(page.queryByRole("button", { name: "Hide Lid", hidden: true })).toBeNull();
  design.close();
});

test("the Bodies list opens to faces and edges and selects them using the view's selection", async () => {
  const { design, editor, page, button, press } = await edit();
  await press("Case");
  const picked = () => design.drawing.selection.picked.map(({ kind }) => kind);
  expect(picked()).toEqual(["body"]);
  expect(button("Case").getAttribute("aria-pressed")).toBe("true");
  await press("Expand Case");
  expect(button("Collapse Case").getAttribute("aria-expanded")).toBe("true");
  await press("Top face");
  expect(picked()).toEqual(["face"]);
  await press("Expand Top face");
  const edge = button("Front top edge");
  fireEvent.keyDown(edge, { key: "Enter", shiftKey: true });
  await editor.updateComplete;
  expect(picked()).toEqual(["face", "edge"]);
  fireEvent.keyDown(edge, { key: " ", shiftKey: true, repeat: true });
  expect(picked()).toEqual(["face", "edge"]);
  fireEvent.keyDown(edge, { key: " ", shiftKey: true });
  await editor.updateComplete;
  expect(picked()).toEqual(["face"]);
  await press("Front top edge");
  expect(picked()).toEqual(["edge"]);
  expect(button("Front top edge").getAttribute("aria-pressed")).toBe("true");
  await press("Collapse Top face");
  expect(page.queryByRole("button", { name: "Front top edge", hidden: true })).toBeNull();
  editor.requestParts("edge");
  await editor.updateComplete;
  expect(button("Top face").hasAttribute("disabled")).toBe(true);
  await press("Hide Case");
  expect(picked()).toEqual([]);
  expect(button("Top face").hasAttribute("disabled")).toBe(true);
  await press("Collapse Case");
  expect(page.queryByRole("button", { name: "Top face", hidden: true })).toBeNull();
  design.close();
});

test("keyboard focus is separate from selection and is cleared when the focused model changes", async () => {
  const { design, editor, page, button, press } = await edit();
  await press("Expand Case");
  const face = button("Top face");
  const focusVisible = spyOn(face, "matches").mockImplementation((selector) => selector === ":focus-visible");
  try {
    fireEvent.focus(face);
    await editor.updateComplete;
    expect(page.getByText("Focus on Top face, Case · Space selects")).toBeTruthy();
    expect(design.drawing.selection.picked).toEqual([]);
    editor.requestParts("face");
    await editor.updateComplete;
    expect(page.getByText("Focus on Top face, Case · Space adds or removes")).toBeTruthy();
    editor.requestParts("edge");
    await editor.updateComplete;
    expect(page.queryByText(/Focus on/)).toBeNull();
    editor.requestParts(undefined);
    fireEvent.blur(face);
    await editor.updateComplete;
    expect(page.queryByText(/Focus on/)).toBeNull();
    fireEvent.focus(face);
    await editor.updateComplete;
    await press("Hide Case");
    expect(page.queryByText(/Focus on/)).toBeNull();
    focusVisible.mockReturnValue(false);
    await press("Show Case");
    fireEvent.focus(face);
    await editor.updateComplete;
    expect(page.queryByText(/Focus on/)).toBeNull();
  } finally {
    focusVisible.mockRestore();
    design.close();
  }
});

test("the editor knows when the camera moves, until it is closed", async () => {
  const { design, editor } = await edit();
  const move = (detail: unknown) => {
    editor
      .querySelector(".cad-editor-view")
      ?.dispatchEvent(new CustomEvent("viewport-motion", { bubbles: true, detail }));
    return editor.hasAttribute("data-moving");
  };
  expect([move(true), move(false), move("yes"), move(true)]).toEqual([true, false, false, true]);
  editor.remove();
  expect(editor.hasAttribute("data-moving")).toBe(false);
  expect(move(true)).toBe(false);
  design.close();
});
