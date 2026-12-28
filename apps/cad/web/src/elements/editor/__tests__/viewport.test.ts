import { expect, mock, test } from "bun:test";
import { BrowserRuntime } from "@prism3d/shared/runtime";
import { ViewportView } from "@prism3d/shared/viewport-view";
import { waitFor } from "@testing-library/dom";
import { EMPTY_DESIGN } from "../../../design/design";
import { LocalWorker } from "../../../open/__tests__/workers";
import { OpenDesign } from "../../../open/open-design";
import { element } from "../editor";

const tag = "viewport-view";
if (!customElements.get(tag)) customElements.define(tag, ViewportView);
if (!customElements.get("cad-editor")) customElements.define("cad-editor", element);

function edit(placeElement: (owner: string, tag: string) => Promise<HTMLElement>) {
  const runtime = new BrowserRuntime({ installed: [{ id: "host", apiBase: "/api/" }], placeElement });
  const design = new OpenDesign("Bearing", EMPTY_DESIGN, undefined, () => new LocalWorker());
  const editor = Object.assign(new element(), { runtime, design });
  return { editor, design };
}

test("one viewport uses the current draw packet and the open panel's size", async () => {
  const view = document.createElement(tag);
  if (!(view instanceof ViewportView)) throw new Error("Missing view publication in test");
  const load = mock<(owner: string, tag: string) => Promise<HTMLElement>>(async () => view);
  const fit = mock();
  view.fit = fit;
  const { editor, design } = edit(load);
  document.body.append(editor);
  try {
    await editor.updateComplete;
    await editor.updateComplete;
    await view.updateComplete;
    expect(load.mock.calls).toEqual([["host", "viewport-view"]]);
    expect(view.label).toBe("3D model");
    expect(fit).not.toHaveBeenCalled();
    const panel = editor.querySelector(".cad-editor-panel");
    if (!panel) throw new Error("Missing Steps panel");
    Object.defineProperties(panel, { offsetLeft: { value: 12 }, offsetWidth: { value: 224 } });
    design.drawing.receive({
      status: "ready",
      bodies: [
        {
          id: "s_plate/1",
          mesh: {
            points: new Float32Array([0, 0, 0, 20, 0, 0, 0, 20, 0]),
            triangles: new Uint32Array([0, 1, 2]),
          },
        },
      ],
    });
    editor.requestUpdate();
    await editor.updateComplete;
    await view.updateComplete;
    expect(view.insets.left).toBe(236);
    expect(view.bodies).toBe(design.drawing.bodies);
    expect(fit).toHaveBeenCalledTimes(1);
    editor.hasPanel = false;
    await editor.updateComplete;
    expect(view.insets.left).toBe(0);
    expect(fit).toHaveBeenCalledTimes(1);
    for (const [status, bodies] of [
      ["invalid", 1],
      ["too-large", 0],
      ["unavailable", 0],
    ] as const) {
      design.drawing.receive({ status });
      editor.requestUpdate();
      await editor.updateComplete;
      expect(editor.querySelector(".cad-editor-viewport-note")?.getAttribute("role")).toBe("status");
      expect(view.bodies).toHaveLength(bodies);
    }
  } finally {
    editor.remove();
    design.close();
  }
});

test("a refused viewer leaves all the file controls and panels in place", async () => {
  const { editor, design } = edit(async () => {
    throw new Error("Publication is missing");
  });
  document.body.append(editor);
  try {
    await waitFor(() => expect(editor.querySelector(".cad-editor-viewport-note")?.getAttribute("role")).toBe("status"));
    expect(editor.querySelector(".cad-editor-panel")).not.toBeNull();
    expect(editor.querySelector("header button")).not.toBeNull();
    expect(editor.querySelector(tag)).toBeNull();
  } finally {
    editor.remove();
    design.close();
  }
});
