import { afterEach, expect, test } from "bun:test";
import { BrowserRuntime } from "@prism3d/shared/runtime";
import { ViewportView } from "@prism3d/shared/viewport-view";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import { OtherEngine } from "../../../build/__tests__/steps";
import { EMPTY_DESIGN } from "../../../design/design";
import { profile, view } from "../../../open/__tests__/cut-fixture";
import { LocalWorker } from "../../../open/__tests__/workers";
import { OpenDesign } from "../../../open/open-design";
import { element } from "../editor";

customElements.get("cad-editor") ?? customElements.define("cad-editor", element);
customElements.get("viewport-view") ?? customElements.define("viewport-view", ViewportView);

afterEach(() => document.body.replaceChildren());

const base = { ...profile("s_base", 0, 0, 30, 20), name: "Base" };
const side = { ...profile("s_side", 5, 5, 10, 10), name: "Side", input: { ...base.input, plane: "xz" } };
const disabled = { ...side, id: "s_off1", name: "Disabled", enabled: false };
const source = { ...EMPTY_DESIGN, steps: [base, side, disabled] };
const open = (input: typeof source | Blob = source) =>
  new OpenDesign("Profile study", input, {}, () => new LocalWorker({ start: async () => new OtherEngine() }));

test("the Steps eye changes only the view, persists through disable and undo, and is reset on file reopen", async () => {
  const design = open();
  const model = new ViewportView();
  const runtime = new BrowserRuntime({
    installed: [{ id: "host", apiBase: "/api/" }],
    placeElement: async () => model,
  });
  const editor = Object.assign(new element(), { design, runtime });
  document.body.append(editor);
  let reopened: OpenDesign | undefined;
  try {
    const page = within(editor);
    const button = (name: string) => page.queryByRole("button", { name, hidden: true });
    const shown = () => model.bodies.map(({ id }) => String(id));
    const press = async (name: string) => {
      fireEvent.click(page.getByRole("button", { name, hidden: true }));
      await editor.updateComplete;
    };
    await waitFor(() => expect(shown()).toEqual([base.id, side.id]));
    const eye = button("Hide Side");
    const before = design.shown;
    expect(model.marks.strokes.map(({ points }) => points)).toEqual(
      model.bodies.map(({ geometry }) => geometry.points),
    );
    await press("Hide Side");
    expect(button("Show Side")).toBe(eye);
    expect(shown()).toEqual([base.id]);
    expect(model.marks.strokes).toHaveLength(1);
    expect(button("Hide Disabled")).toBeNull();
    expect(design.shown).toBe(before);
    expect(design.isUnkept).toBe(false);

    expect(await design.run({ type: "step.change", step: side.id, enabled: false })).toEqual({ ok: true, value: [] });
    await view(design, 2, []);
    expect(button("Show Side")).toBeNull();
    await design.undo();
    await view(design, 3, []);
    expect(button("Show Side")).not.toBeNull();
    expect(shown()).toEqual([base.id]);

    const { state } = design.shown;
    await press("Show Side");
    expect(shown()).toEqual([base.id, side.id]);
    await press("Hide Side");
    expect(design.shown.state).toBe(state);
    expect(design.shown.canRedo).toBe(true);

    const file = await design.pack();
    if (!file) throw new Error("Expected a CAD file");
    reopened = open(file);
    editor.design = reopened;
    await waitFor(() => expect(shown()).toEqual([base.id, side.id]));
    expect(button("Hide Side")).not.toBeNull();
  } finally {
    reopened?.close();
    design.close();
  }
});
