import { afterEach, expect, test } from "bun:test";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import { OtherEngine, raised } from "../../../build/__tests__/steps";
import { EMPTY_DESIGN, type Step } from "../../../design/design";
import { LocalWorker } from "../../../open/__tests__/workers";
import { OpenDesign } from "../../../open/open-design";
import { element } from "../editor";
import { profile } from "../extrude-draft";
import { type FaceChoice, faceOutline, pickedFace, sketchFrame } from "../sketch-face";

customElements.get("cad-editor") ?? customElements.define("cad-editor", element);
afterEach(() => document.body.replaceChildren());

const base: Step = {
  id: "s_base",
  type: "sketch",
  version: 2,
  name: "Base",
  enabled: true,
  madeBy: "person",
  input: { shape: "rectangle", plane: "xy", x: "0 mm", y: "0 mm", width: "48 mm", height: "28 mm" },
};
const solid = raised("s_solid", base.id, "18 mm");

async function mount() {
  const open = new OpenDesign(
    "Face sketch",
    { ...EMPTY_DESIGN, steps: [base, solid] },
    {},
    () => new LocalWorker({ start: async () => new OtherEngine() }),
  );
  const editor = Object.assign(new element(), { design: open });
  document.body.append(editor);
  const find = within(editor);
  const press = async (name: string) => {
    fireEvent.click(find.getByRole("button", { name, hidden: true }));
    await editor.updateComplete;
  };
  await waitFor(() => expect(open.shown.isBuilding).toBe(false));
  const model = open.drawing.selection.models[0];
  if (!model?.parts) throw new Error("Missing solid with faces");
  const index = model.parts.forms.findIndex((form) => form.kind === "flat" && form.normal[2] > 0.9);
  const top = { body: model.id, kind: "face", index } as const;
  open.drawing.selection.click(top, false);
  return { open, editor, find, press, model, top };
}

test("a named flat face stays selected through confirmation and is saved when drawing a circle", async () => {
  const { open, editor, find, press } = await mount();
  try {
    await press("Sketch");
    const card = () => find.getByRole("region", { name: "Sketch on selected face", hidden: true });
    expect(within(card()).getByRole("button", { name: "Use this face", hidden: true })).toBeTruthy();
    fireEvent.keyDown(card(), { key: "Escape", bubbles: true });
    await editor.updateComplete;
    expect(open.shown.state.design.steps).toHaveLength(2);
    await press("Sketch");
    await press("Use this face");
    const canvas = find.getByRole("img", { name: "Face sketch canvas", hidden: true });
    expect(canvas.querySelector(".cad-editor-sketch-face-outline")).toBeTruthy();
    // A face already fixes where its sketch is, so only a base plane can be moved.
    expect(find.queryByRole("button", { name: "Sketch plane", hidden: true })).toBeNull();
    await press("Circle");
    fireEvent.input(find.getByLabelText("Center U"), { target: { value: "8" } });
    fireEvent.input(find.getByLabelText("Center V"), { target: { value: "10" } });
    fireEvent.input(find.getByLabelText("Diameter"), { target: { value: "4" } });
    const form = () => find.getByRole("form", { name: "Circle", hidden: true });
    fireEvent.submit(form());
    await editor.updateComplete;
    fireEvent.submit(form());
    await waitFor(() => expect(open.shown.state.design.steps).toHaveLength(3));
    expect(open.shown.state.design.steps[2]).toMatchObject({
      version: 14,
      input: {
        plane: "xy",
        shape: "circle",
        face: { kind: "face", face: "s_solid/end" },
        x: "8 mm",
        y: "10 mm",
        diameter: "4 mm",
      },
    });
    await waitFor(() => expect(open.shown.isBuilding).toBe(false));
    const attached = open.shown.state.design.steps[2];
    if (!attached) throw new Error("Missing attached sketch");
    expect(sketchFrame(open, attached.id)?.origin).toEqual([0, 0, 18]);
    expect(profile(attached, open)?.shape?.frame?.normal).toEqual([0, 0, 1]);
  } finally {
    open.close();
  }
});

test("a flat face with no persistent name can still be seen but cannot become a sketch plane", async () => {
  const { open, find, press, model, top } = await mount();
  try {
    if (!model.parts) throw new Error("Missing solid with faces");
    const { parts } = model;
    const topology = { ...parts.topology, faces: parts.topology.faces.map((face) => ({ ...face, names: [] })) };
    open.drawing.selection.follow([{ ...model, parts: { ...parts, topology } }]);
    open.drawing.selection.click(top, false);
    expect(pickedFace(open)).toBeUndefined();
    await press("Sketch");
    expect(find.getByRole("form", { name: "Choose a sketch plane", hidden: true })).toBeTruthy();
    expect(find.getByText(/This face can’t be used as a sketch plane/)).toBeTruthy();
  } finally {
    open.close();
  }
});

test("the face guide is omitted if its drawing data is missing or above the drawing limit", async () => {
  const { open } = await mount();
  try {
    const choice = pickedFace(open);
    if (!choice?.model.parts) throw new Error("Missing selected face");
    const { model } = choice;
    const { parts } = choice.model;
    const withLines = (lines: typeof parts.lines): FaceChoice => ({
      ...choice,
      model: { ...model, parts: { ...parts, lines } },
    });
    expect(faceOutline({ ...choice, model: { ...model, parts: undefined } })).toBeUndefined();
    expect(faceOutline(withLines({ ...parts.lines, edges: [] }))).toBeUndefined();
    expect(
      faceOutline(withLines({ ...parts.lines, edges: parts.lines.edges.map(() => ({ first: 0, count: 8_193 })) })),
    ).toBeUndefined();
  } finally {
    open.close();
  }
});
