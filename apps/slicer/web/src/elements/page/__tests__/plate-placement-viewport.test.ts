import { expect, spyOn, test } from "bun:test";
import { BrowserRuntime } from "@prism3d/shared/runtime";
import { bodyId, type Geometry } from "@prism3d/shared/viewport";
import { ViewportView } from "@prism3d/shared/viewport-view";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import { html, render } from "lit";
import { graphics } from "../../../../../../../shared/web/src/viewport/__tests__/gl";
import { HOME, sightOf, standardView } from "../../../../../../../shared/web/src/viewport/camera";
import { EditorDocument } from "../../../open/editor-document";
import type { CopyDraft } from "../../../open/model-copy";
import { ModelPlacement, type PlacementScene } from "../../../open/model-placement";
import { layFlatShortcut } from "../lay-flat-tool";
import { PlacementControls } from "../placement-controls";
import { PlateViewport } from "../plate-viewport";

if (!customElements.get("viewport-view")) customElements.define("viewport-view", ViewportView);

function mountViewport(geometry: Geometry = { points: new Float32Array([0, 0, 0, 10, 0, 0, 0, 10, 0]) }) {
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
  let shown = scene;
  function draw() {
    placement.sync("plate1", shown);
    render(html`${placement.tools()}${viewport.render(shown, placement)}`, area);
    viewport.sync(runtime, area, shown, draw, placement, draft);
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
    refresh() {
      const plate = documentModel.read("plate1");
      if (!plate) throw new Error("Missing plate");
      shown = { ...scene };
      model.observe(shown, plate.id, plate.membership);
      draw();
    },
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

const tetrahedron = {
  points: new Float32Array([0, 0, 0, 30, 0, 0, 0, 30, 0, 0, 0, 30]),
  triangles: new Uint32Array([0, 2, 1, 0, 1, 3, 0, 3, 2, 1, 2, 3]),
};

async function layFlatViewport() {
  const { context, webgl } = graphics(document.createElement("canvas"));
  const getContext = spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(webgl);
  const fixture = mountViewport(tetrahedron);
  fixture.draw();
  await waitFor(() => expect(fixture.view.bodies[0]?.geometry).toBe(tetrahedron));
  const canvas = fixture.view.querySelector("canvas");
  if (!canvas) throw new Error("Missing canvas");
  Object.defineProperties(canvas, { clientWidth: { value: 100 }, clientHeight: { value: 100 } });
  const region = within(fixture.area);
  const tool = within(region.getByRole("group", { name: "Part placement" })).getByRole("button", {
    name: "Lay on Face",
  });
  const confirm = () =>
    within(region.getByRole("region", { name: "Lay on Face" })).getByRole("button", { name: "Lay on face" });
  return {
    ...fixture,
    canvas,
    region,
    tool,
    confirm,
    cleanup() {
      fixture.cleanup();
      getContext.mockRestore();
      context.mockRestore();
    },
  };
}

test("Lay flat shares the viewer with Measure, shows the nearest face on aim, and confirms with the keyboard", async () => {
  const fixture = await layFlatViewport();
  const { canvas, documentModel, placement, tool, view, confirm } = fixture;
  try {
    const measure = within(view).getByRole("button", { name: "Measure" }) as HTMLButtonElement;
    measure.click();
    expect(measure.getAttribute("aria-pressed")).toBe("true");
    tool.click();
    expect(measure.disabled).toBe(true);
    expect(measure.getAttribute("aria-pressed")).toBe("false");
    expect(document.activeElement).toBe(canvas);

    const move = new PointerEvent("pointermove", { bubbles: true, clientX: 54, clientY: 46 });
    Object.defineProperties(move, { offsetX: { value: 54 }, offsetY: { value: 46 } });
    fireEvent(canvas, move);
    await waitFor(() => expect(view.marks.strokes).toHaveLength(1));
    fireEvent.pointerOut(canvas);
    expect(view.marks.strokes).toHaveLength(0);
    fireEvent.keyDown(canvas, { key: "ArrowRight" });
    const cursor = view.querySelector<HTMLElement>("[data-lay-flat-cursor]");
    expect(cursor?.hidden).toBe(false);
    fireEvent(view, new CustomEvent("viewport-camera"));
    expect(view.marks.strokes).toHaveLength(1);

    fireEvent.keyDown(canvas, { key: " " });
    expect(confirm().isConnected).toBe(true);
    expect(documentModel.history.undo).toBe(false);
    expect(cursor?.hidden).toBe(true);
    expect(placement.summary?.selectionTitle).toBe("Fixture");
    fireEvent.keyDown(canvas, { key: "Enter", repeat: true });
    expect(documentModel.history.undo).toBe(false);
    fireEvent.keyDown(canvas, { key: "Enter" });
    expect(placement.lay.status).toBeDefined();
    expect(view.marks.strokes).toHaveLength(0);
    expect(measure.disabled).toBe(false);
    expect(documentModel.command({ type: "undo" })).toBe(true);
    expect(documentModel.history.undo).toBe(false);
  } finally {
    fixture.cleanup();
  }
});

test("refusal, retry and geometry refresh keep old face actions out of history", async () => {
  const fixture = await layFlatViewport();
  const { canvas, click, confirm, documentModel, placement, region, tool } = fixture;
  try {
    tool.click();
    placement.lay.setMode("triangle");
    fixture.refresh();
    expect(placement.lay.face?.mode).toBe("triangle");
    fireEvent.keyDown(canvas, { key: "Escape" });
    tool.click();
    expect(placement.lay.face?.mode).toBe("hull");
    expect(placement.lay.status).toBeDefined();
    click(8, 10);
    const again = () => region.getByRole("button", { name: "Choose again" });
    expect(placement.lay.face?.message).toBe("miss");
    expect(document.activeElement).toBe(again());
    click(53, 47);
    expect(placement.lay.face?.chosen).toBeUndefined();
    again().click();
    click(53, 47);
    expect(confirm().isConnected).toBe(true);
    fixture.refresh();
    expect(placement.lay.face?.message).toBe("stale");
    again().click();
    click(53, 47);
    expect(confirm().isConnected).toBe(true);
    fireEvent.keyDown(canvas, { key: "Escape" });
    expect(placement.lay.face).toBeUndefined();
    expect(document.activeElement).toBe(tool);
    expect(documentModel.history.undo).toBe(false);
  } finally {
    fixture.cleanup();
  }
});

test("the mode control changes only while it has focus, and switching clears an unconfirmed pick", async () => {
  const fixture = await layFlatViewport();
  const { canvas, documentModel, placement, region, tool, view } = fixture;
  try {
    tool.click();
    const modes = region.getByRole("radiogroup", { name: "Mode" });
    const hull = within(modes).getByRole("radio", { name: "Convex hull" }) as HTMLInputElement;
    const facet = () => within(modes).getByRole("radio", { name: "Triangular facet" }) as HTMLInputElement;
    expect(hull.checked).toBe(true);
    expect(facet().checked).toBe(false);
    expect(region.getByRole("button", { name: "Cancel" })).toBeTruthy();
    hull.focus();
    expect(fireEvent.keyDown(hull, { key: "ArrowRight" })).toBe(false);
    await waitFor(() => expect(facet().checked).toBe(true));
    expect(document.activeElement).toBe(facet());
    expect(placement.lay.face?.mode).toBe("triangle");
    expect(view.querySelector<HTMLElement>("[data-lay-flat-cursor]")?.hidden).not.toBe(false);
    fireEvent.keyDown(facet(), { key: "ArrowLeft" });
    await waitFor(() => expect(hull.checked).toBe(true));
    expect(document.activeElement).toBe(hull);
    expect(placement.lay.face?.mode).toBe("hull");
    canvas.focus();
    fireEvent.keyDown(canvas, { key: "ArrowRight" });
    expect(placement.lay.face?.mode).toBe("hull");
    expect(view.querySelector<HTMLElement>("[data-lay-flat-cursor]")?.hidden).toBe(false);
    fireEvent.keyDown(canvas, { key: " " });
    expect(fixture.confirm().isConnected).toBe(true);
    hull.focus();
    fireEvent.keyDown(hull, { key: "ArrowRight" });
    await waitFor(() => expect(placement.lay.face?.chosen).toBeUndefined());
    expect(document.activeElement).toBe(facet());
    expect(placement.lay.face?.mode).toBe("triangle");
    expect(documentModel.history.undo).toBe(false);
  } finally {
    fixture.cleanup();
  }
});

test("F invokes Lay flat from a placement surface, without capturing other controls", () => {
  const page = document.createElement("slicer-page");
  const viewport = document.createElement("viewport-view");
  const canvas = document.createElement("canvas");
  const field = document.createElement("input");
  const button = document.createElement("button");
  button.dataset["placementTool"] = "lay-flat";
  viewport.append(canvas);
  page.append(viewport, field, button);
  let opened = 0;
  button.addEventListener("click", () => opened++);
  page.addEventListener("keydown", layFlatShortcut);
  fireEvent.keyDown(field, { key: "f" });
  fireEvent.keyDown(canvas, { key: "f", ctrlKey: true });
  expect(opened).toBe(0);
  expect(fireEvent.keyDown(canvas, { key: "F" })).toBe(false);
  expect(opened).toBe(1);
});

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
