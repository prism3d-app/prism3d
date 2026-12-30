import { afterEach, expect, spyOn, test } from "bun:test";
import { BrowserRuntime } from "@prism3d/shared/runtime";
import { ViewportView } from "@prism3d/shared/viewport-view";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import { OtherEngine, raised, sketched, types } from "../../../build/__tests__/steps";
import type { Measurement } from "../../../build/measurement";
import { EMPTY_DESIGN } from "../../../design/design";
import { LocalWorker } from "../../../open/__tests__/workers";
import { OpenDesign } from "../../../open/open-design";
import { element } from "../editor";

customElements.get("viewport-view") ?? customElements.define("viewport-view", ViewportView);
customElements.get("cad-editor") ?? customElements.define("cad-editor", element);

afterEach(() => document.body.replaceChildren());

async function edit() {
  const view = new ViewportView();
  const runtime = new BrowserRuntime({ installed: [{ id: "host", apiBase: "/api/" }], placeElement: async () => view });
  const design = new OpenDesign(
    "Case",
    {
      ...EMPTY_DESIGN,
      steps: [sketched("s_base", "0 mm", "40 mm"), raised("s_plate", "s_base", "10 mm")],
      bodies: [{ id: "s_plate/1", name: "Plate" }],
    },
    {},
    () => new LocalWorker({ types, start: async () => new OtherEngine() }),
  );
  const editor = Object.assign(new element(), { design, runtime });
  document.body.append(editor);
  await waitFor(() => expect(view.bodies.filter(({ geometry }) => !geometry.lines)).toHaveLength(1));
  const page = within(editor);
  const button = (name: string) => page.getByRole("button", { name, hidden: true });
  const press = async (name: string) => {
    fireEvent.click(button(name));
    await editor.updateComplete;
    await view.updateComplete;
  };
  await press("Expand Plate");
  await press("Expand Top face");
  await press("Measure");
  return { design, editor, view, page, press };
}

test("a late measurement does not replace a newer one when picks change", async () => {
  const { design, view, editor, page, press } = await edit();
  const before = design.shown.state;
  const later = Promise.withResolvers<Measurement | undefined>();
  const measure = spyOn(design, "measure")
    .mockReturnValueOnce(later.promise)
    .mockResolvedValueOnce({ kind: "distance", mm: 0 });
  try {
    await press("Front top edge");
    expect(page.getByText("Measuring…")).toBeTruthy();
    await press("Top face");
    await page.findByText("0 mm");
    later.resolve({ kind: "length", mm: 40 });
    await later.promise;
    await editor.updateComplete;
    expect(page.queryByText("40 mm")).toBeNull();
    expect(measure.mock.calls.map(([, picks]) => picks.map(({ kind }) => kind))).toEqual([["edge"], ["edge", "face"]]);
    expect(design.shown.state).toBe(before);
    expect(view.boxSelection).toBe(false);
    fireEvent.keyDown(editor, { key: "Escape" });
    await editor.updateComplete;
    expect(page.queryByText("0 mm")).toBeNull();
    fireEvent.keyDown(editor, { key: "Escape" });
    await editor.updateComplete;
    expect(view.toolPanel).toBeUndefined();
    expect(view.boxSelection).toBe(true);
  } finally {
    measure.mockRestore();
    design.close();
  }
});

test("a refused copy leaves the measurement available and explains what to do", async () => {
  const { design, page, press } = await edit();
  const measure = spyOn(design, "measure").mockResolvedValueOnce({ kind: "length", mm: 40 });
  const clipboard = spyOn(navigator.clipboard, "writeText").mockRejectedValueOnce(new Error("Clipboard denied"));
  try {
    await press("Front top edge");
    await page.findByText("40 mm");
    await press("Copy length");
    await page.findByText("Couldn’t copy. Select the value to copy it manually.");
    expect(page.getByText("40 mm")).toBeTruthy();
    expect(clipboard).toHaveBeenCalledWith("40 mm");
  } finally {
    clipboard.mockRestore();
    measure.mockRestore();
    design.close();
  }
});
