import { expect, test } from "bun:test";
import { BrowserRuntime } from "@prism3d/shared/runtime";
import { bodyId } from "@prism3d/shared/viewport";
import { ViewportView } from "@prism3d/shared/viewport-view";
import { waitFor, within } from "@testing-library/dom";
import { html, render } from "lit";
import { HOME, sightOf, standardView } from "../../../../../../../shared/web/src/viewport/camera";
import { EditorDocument } from "../../../open/editor-document";
import type { CopyDraft } from "../../../open/model-copy";
import { ModelPlacement, type PlacementScene } from "../../../open/model-placement";
import { PlacementControls } from "../placement-controls";
import { PlateViewport } from "../plate-viewport";

if (!customElements.get("viewport-view")) customElements.define("viewport-view", ViewportView);

function mountViewport() {
  const view = new ViewportView();
  let fits = 0;
  view.fit = () => {
    fits++;
  };
  Object.defineProperty(view, "sight", { value: sightOf(standardView(HOME, "top"), [100, 100]) });
  const runtime = new BrowserRuntime({ installed: [{ id: "host", apiBase: "/api/" }], placeElement: async () => view });
  const viewport = new PlateViewport();
  const area = document.createElement("section");
  document.body.append(area);
  const geometry = { points: new Float32Array([0, 0, 0, 10, 0, 0, 0, 10, 0]) };
  const scene: PlacementScene = {
    status: "ready",
    area: [
      [0, 0, 0],
      [20, 20, 0],
    ],
    bed: [
      [0, 0],
      [20, 0],
      [20, 20],
      [0, 20],
    ],
    bodies: [{ id: bodyId("fixture"), geometry }],
    occurrences: [
      {
        part: { source: 0, plate: 1, index: 0 },
        name: "Fixture",
        bounds: [
          [0, 0, 0],
          [10, 10, 0],
        ],
        start: 0,
        end: 1,
      },
    ],
  };
  const documentModel = new EditorDocument(
    () => true,
    () => {},
  );
  documentModel.open([{ number: 1, name: null }]);
  const model = new ModelPlacement(documentModel);
  const opened = documentModel.read("plate1");
  if (!opened) throw new Error("Missing plate");
  model.observe(scene, "plate1", opened.membership);
  const placement = new PlacementControls(model, draw);
  let draft: CopyDraft | undefined;
  placement.sync("plate1", scene);
  function draw() {
    render(html`${placement.tools()}${viewport.render(scene, placement)}`, area);
    viewport.sync(runtime, area, scene, draw, placement, draft);
  }
  function click(x: number, y: number, count = 1) {
    view.dispatchEvent(
      new CustomEvent("viewport-click", { detail: { x, y, count, isShift: false, pointer: "mouse" } }),
    );
  }
  return {
    view,
    area,
    geometry,
    documentModel,
    placement,
    draw,
    click,
    fits: () => fits,
    copy(value: CopyDraft | undefined) {
      draft = value;
      draw();
    },
    cleanup() {
      viewport.disconnect();
      area.remove();
    },
  };
}

test("viewport selection resolves the actual body, without replacing geometry or fitting the camera", async () => {
  const { view, area, geometry, placement, draw, click, fits, cleanup } = mountViewport();
  try {
    draw();
    await waitFor(() => expect(view.bodies[0]?.geometry).toBe(geometry));
    await waitFor(() => expect(fits()).toBe(1));
    click(52, 48, 2);
    expect(placement.summary).toBeUndefined();
    click(52, 48);
    expect(placement.summary?.selectionTitle).toBe("Fixture");
    expect(view.bodies[0]).toMatchObject({ highlighted: true });
    const measure = within(view).getByRole("button", { name: "Measure" });
    measure.click();
    click(75, 60);
    expect(placement.summary?.selectionTitle).toBe("Fixture");
    measure.click();
    click(75, 60);
    expect(placement.summary).toBeUndefined();
    expect(view.bodies[0]?.geometry).toBe(geometry);
    expect(fits()).toBe(1);
    click(52, 48);
    within(area).getByRole("button", { name: "Move" }).click();
    const canvas = view.querySelector("canvas");
    if (!canvas) throw new Error("Missing keyboard target");
    const event = new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true });
    canvas.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(view.bodies[0]?.transform?.[3]).toEqual([1, 0, 0]);
  } finally {
    cleanup();
  }
});

test("the copy draft draws and fits uncommitted instances, then goes away on cancel", async () => {
  const { view, geometry, documentModel, placement, draw, fits, copy, cleanup } = mountViewport();
  try {
    draw();
    await waitFor(() => expect(fits()).toBe(1));
    const part = { source: 0, plate: 1, index: 0 };
    expect(placement.copy("plate2", part)).toBeUndefined();
    copy(placement.copy("plate1", part)?.preview(1));
    expect(view.bodies[1]?.transform?.[3]).toEqual([12, 0, 0]);
    expect(view.bodies[1]?.geometry).toBe(geometry);
    await waitFor(() => expect(fits()).toBe(2));
    copy(undefined);
    expect(view.bodies.some(({ id }) => id.startsWith("copy-draft:"))).toBe(false);
    expect(documentModel.history.undo).toBe(false);
  } finally {
    cleanup();
  }
});

test("a locked part can be dragged directly; Escape cancels and release commits without unlocking", async () => {
  const { view, documentModel, placement, draw, fits, cleanup } = mountViewport();
  try {
    draw();
    await waitFor(() => expect(fits()).toBe(1));
    const part = { source: 0, plate: 1, index: 0 };
    expect(documentModel.setPartLock("plate1", [part], true)).toBe(true);
    const canvas = view.querySelector("canvas");
    if (!canvas) throw new Error("Missing canvas");
    canvas.setPointerCapture = () => {};
    canvas.hasPointerCapture = () => false;
    const pointer = (type: string, x: number) =>
      canvas.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          cancelable: true,
          button: 0,
          isPrimary: true,
          pointerId: 1,
          pointerType: "mouse",
          clientX: x,
          clientY: 48,
        }),
      );
    expect(pointer("pointerdown", 52)).toBe(false);
    pointer("pointermove", 66);
    expect(view.bodies[0]?.transform?.[3][0]).toBeGreaterThan(0);
    expect(placement.state).toBeUndefined();
    const cancelKey = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    canvas.dispatchEvent(cancelKey);
    expect(cancelKey.defaultPrevented).toBe(true);
    pointer("pointerup", 66);
    expect(view.bodies[0]?.transform).toBeUndefined();
    expect(documentModel.command({ type: "undo" })).toBe(true);
    expect(documentModel.read("plate1")?.lockedParts).toEqual([]);
    expect(documentModel.command({ type: "redo" })).toBe(true);
    expect(pointer("pointerdown", 52)).toBe(false);
    pointer("pointermove", 66);
    pointer("pointerup", 66);
    expect(documentModel.read("plate1")?.membership.placements?.[0]?.transform[3][0]).toBeGreaterThan(0);
    expect(documentModel.read("plate1")?.lockedParts).toEqual([part]);
  } finally {
    cleanup();
  }
});
