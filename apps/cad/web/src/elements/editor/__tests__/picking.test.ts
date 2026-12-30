import { afterEach, expect, test } from "bun:test";
import { BrowserRuntime } from "@prism3d/shared/runtime";
import type { ViewportBox, ViewportPoint } from "@prism3d/shared/viewport";
import { ViewportView } from "@prism3d/shared/viewport-view";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import { OtherEngine, raised, sketched, types } from "../../../build/__tests__/steps";
import { EMPTY_DESIGN } from "../../../design/design";
import type { Point } from "../../../engine/engine";
import { LocalWorker } from "../../../open/__tests__/workers";
import { OpenDesign } from "../../../open/open-design";
import { element } from "../editor";

customElements.get("viewport-view") ?? customElements.define("viewport-view", ViewportView);
customElements.get("cad-editor") ?? customElements.define("cad-editor", element);

const plate = {
  ...EMPTY_DESIGN,
  parameters: [{ id: "p_width", name: "width", kind: "length" as const, value: "40 mm", note: "" }],
  steps: [sketched("s_base", "0 mm", "width"), raised("s_plate", "s_base", "10 mm")],
  bodies: [{ id: "s_plate/1", name: "Plate" }],
};

afterEach(() => document.body.replaceChildren());

async function edit() {
  const view = new ViewportView();
  const runtime = new BrowserRuntime({ installed: [{ id: "host", apiBase: "/api/" }], placeElement: async () => view });
  const start = async () => new OtherEngine();
  const design = new OpenDesign("Bracket", plate, {}, () => new LocalWorker({ types, start }));
  const editor = Object.assign(new element(), { runtime, design });
  document.body.append(editor);
  await waitFor(() => expect(view.marks.strokes).toHaveLength(2));
  const canvas = view.querySelector("canvas");
  if (!canvas) throw new Error("The view has no canvas");
  Object.defineProperties(canvas, { clientWidth: { value: 900 }, clientHeight: { value: 600 } });
  view.fit();
  const place = (point: Point) => {
    const [clientX = 0, clientY = 0] = view.sight?.place(point) ?? [];
    return { clientX, clientY };
  };
  const settle = async () => {
    await new Promise((done) => requestAnimationFrame(done));
    await editor.updateComplete;
    await view.updateComplete;
  };
  const point = async (at: Point) => {
    canvas.dispatchEvent(new PointerEvent("pointermove", { ...place(at), pointerId: 1 }));
    await settle();
  };
  const click = async (at: Point, more: MouseEventInit = {}) => {
    canvas.setPointerCapture = () => undefined;
    canvas.dispatchEvent(new PointerEvent("pointerdown", { ...place(at), pointerId: 1, cancelable: true }));
    canvas.dispatchEvent(new PointerEvent("pointerup", { ...place(at), pointerId: 1 }));
    canvas.dispatchEvent(new MouseEvent("click", { ...place(at), detail: 1, ...more }));
    await settle();
  };
  const page = within(editor);
  const status = () => {
    const title = page.getByRole("status", { name: "Selection" });
    return [title.textContent, title.nextElementSibling?.textContent];
  };
  return { editor, view, canvas, design, status, point, click, place, settle };
}

const [front, top, frontEdge, beside]: readonly Point[] = [
  [20, 0, 5],
  [20, 10, 10],
  [20, 0, 10],
  [-30, 0, 10],
];
const at = (point: Point | undefined) => point ?? ([0, 0, 0] as const);

test("the status bar names what a click would select, and then what is selected", async () => {
  const { design, status, point, click } = await edit();
  expect(status()).toEqual(["Nothing selected", "1 body"]);
  await point(at(front));
  expect(status()).toEqual(["Nothing selected", "Pointing at Front face, Plate"]);
  await click(at(front));
  expect(status()).toEqual(["Front face, Plate", "1 face · Pointing at Front face, Plate"]);
  await point(at(beside));
  expect(status()).toEqual(["Front face, Plate", "1 face"]);
  await click(at(frontEdge), { shiftKey: true });
  expect(status()).toEqual(["1 face, 1 edge", "Front face, Front top edge · Plate"]);
  await click(at(beside));
  expect(status()).toEqual(["Nothing selected", "1 body"]);
  expect(design.shown.canUndo).toBe(false);
  design.close();
});

test("the view draws what is selected and pointed at, and nothing is pointed at while the model moves", async () => {
  const { editor, view, design, point, click, settle } = await edit();
  const outlines = new Set(view.bodies.filter(({ geometry }) => geometry.lines).map(({ geometry }) => geometry.points));
  const partStrokes = () => view.marks.strokes.filter(({ points }) => !outlines.has(points));
  await point(at(top));
  expect(partStrokes()).toHaveLength(2);
  await click(at(top));
  expect([partStrokes().length, view.marks.tints.length]).toEqual([3, 1]);
  view.dispatchEvent(new CustomEvent("viewport-motion", { bubbles: true, detail: true }));
  await editor.updateComplete;
  expect(partStrokes()).toHaveLength(2);
  await point(at(front));
  expect(partStrokes()).toHaveLength(2);
  view.dispatchEvent(new CustomEvent("viewport-motion", { bubbles: true, detail: false }));
  await settle();
  expect(partStrokes()).toHaveLength(3);
  design.close();
});

test("Escape clears the selection, unless something else needs it", async () => {
  const { editor, design, status, click } = await edit();
  await click(at(front));
  const field = document.body.appendChild(document.createElement("input"));
  fireEvent.keyDown(field, { key: "Escape" });
  await editor.updateComplete;
  expect(status()[0]).toBe("Front face, Plate");
  expect(fireEvent.keyDown(document.body, { key: "Escape" })).toBe(false);
  await editor.updateComplete;
  expect(status()[0]).toBe("Nothing selected");
  expect(fireEvent.keyDown(document.body, { key: "Escape" })).toBe(true);
  design.close();
});

test("the selection follows a rebuild and is still there when the editor is opened again", async () => {
  const { editor, view, design, status, click } = await edit();
  await click(at(front));
  await click(at(frontEdge), { shiftKey: true });
  await design.run({ type: "parameter.change", parameter: "p_width", value: "60 mm" });
  await waitFor(() => expect(Math.max(...(view.bodies[0]?.geometry.points ?? []))).toBe(60));
  await editor.updateComplete;
  expect(status()[0]).toBe("1 face, 1 edge");
  editor.remove();
  document.body.append(editor);
  await editor.updateComplete;
  expect(status()[0]).toBe("1 face, 1 edge");
  design.close();
});

test("a long selection says how many more there are", async () => {
  const { design, editor, status } = await edit();
  const { selection } = design.drawing;
  for (const index of [0, 1, 2, 3, 4]) selection.click({ body: "s_plate/1", kind: "corner", index }, true);
  editor.requestUpdate();
  await editor.updateComplete;
  expect(status()[0]).toBe("5 corners");
  expect(status()[1]?.split(", ")).toHaveLength(4);
  expect(status()[1]?.endsWith(", 2 more · Plate")).toBe(true);
  design.close();
});

test("a box previews the parts before release and cancellation keeps the previous selection", async () => {
  const { editor, view, design, click, place, settle } = await edit();
  await click(at(frontEdge));
  const on = (point: Point): ViewportPoint => {
    const { clientX, clientY } = place(point);
    return { x: clientX, y: clientY, pointer: "mouse" };
  };
  const to = on([16, 14, 10]);
  const from = on([24, 6, 10]);
  const event = (detail?: ViewportBox) =>
    view.dispatchEvent(new CustomEvent("viewport-box", { bubbles: true, detail }));
  event({ from, to, done: false });
  await settle();
  const box = editor.querySelector(".cad-editor-selection-box");
  expect(box?.hasAttribute("data-crossing")).toBe(true);
  expect(view.marks.strokes.filter(({ dash }) => dash !== undefined)).toHaveLength(1);
  expect(design.drawing.selection.picked.map(({ kind }) => kind)).toEqual(["edge"]);
  event();
  await settle();
  expect(editor.querySelector(".cad-editor-selection-box")).toBeNull();
  expect(view.marks.strokes.filter(({ dash }) => dash !== undefined)).toHaveLength(0);
  event({ from: to, to: from, done: false });
  await settle();
  expect(editor.querySelector(".cad-editor-selection-box")?.hasAttribute("data-crossing")).toBe(false);
  expect(view.marks.strokes.filter(({ dash }) => dash !== undefined)).toHaveLength(0);
  event({ from, to, done: true });
  await settle();
  expect(design.drawing.selection.picked.map(({ kind }) => kind)).toEqual(["edge", "face"]);
  design.close();
});

/** Happy DOM has no top layer. Browser tests exercise native positioning, focus and dismissal. */
async function withPopover(run: () => Promise<void>) {
  const keys = ["showPopover", "hidePopover"] as const;
  const previous = keys.map((key) => Object.getOwnPropertyDescriptor(HTMLElement.prototype, key));
  for (const key of keys)
    Object.defineProperty(HTMLElement.prototype, key, {
      configurable: true,
      value() {},
    });
  try {
    await run();
  } finally {
    keys.forEach((key, index) => {
      const descriptor = previous[index];
      if (descriptor) Object.defineProperty(HTMLElement.prototype, key, descriptor);
      else Reflect.deleteProperty(HTMLElement.prototype, key);
    });
  }
}

test("the menu reaches a covered face and Escape returns focus without clearing it", async () => {
  await withPopover(async () => {
    const { editor, canvas, view, design, place, click, settle } = await edit();
    const request = (point: Point) => {
      const { clientX, clientY } = place(point);
      return view.dispatchEvent(
        new CustomEvent("viewport-context", {
          bubbles: true,
          cancelable: true,
          detail: { x: clientX, y: clientY, pointer: "mouse" },
        }),
      );
    };
    expect(request(at(beside))).toBe(true);
    await click(at(top));
    expect(request(at(top))).toBe(false);
    await settle();
    const menu = within(editor).getByRole("menu", { name: "Model selection" });
    const items = within(menu);
    const first = items.getByRole("menuitem", { name: "Select body" });
    const back = items.getByRole("menuitem", { name: "Back face, Plate" });
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(first, { key: "End" });
    expect(document.activeElement).toBe(back);
    fireEvent.keyDown(back, { key: "ArrowDown" });
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(first, { key: "ArrowUp" });
    expect(document.activeElement).toBe(back);
    fireEvent.keyDown(back, { key: "Home" });
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(first, { key: "Escape" });
    await settle();
    expect(document.activeElement).toBe(canvas);
    expect(within(editor).queryByRole("menu")).toBeNull();
    expect(design.drawing.selection.picked.map(({ kind }) => kind)).toEqual(["face"]);

    request(at(top));
    await settle();
    const [topFace] = design.drawing.selection.picked;
    fireEvent.click(within(editor).getByRole("menuitem", { name: "Back face, Plate" }));
    await settle();
    expect(design.drawing.selection.picked[0]?.index).not.toBe(topFace?.index);
    request(at(top));
    await settle();
    fireEvent.click(within(editor).getByRole("menuitem", { name: "Select body" }));
    await settle();
    expect(design.drawing.selection.picked.map(({ kind }) => kind)).toEqual(["body"]);
    request(at(top));
    await settle();
    fireEvent.click(within(editor).getByRole("menuitem", { name: "Show only this" }));
    await settle();
    request(at(top));
    await settle();
    fireEvent.click(within(editor).getByRole("menuitem", { name: "Hide" }));
    await settle();
    expect(view.bodies.map(({ visible }) => visible)).toEqual([false]);
    expect(design.drawing.selection.picked).toEqual([]);

    design.drawing.setHidden("s_plate/1", false);
    editor.requestParts("edge");
    await settle();
    request(at(top));
    await settle();
    const limited = within(editor).getByRole("menu");
    expect(
      within(limited)
        .getAllByRole("menuitem")
        .map((item) => item.textContent),
    ).toEqual(["Hide", "Show only this", "Section here"]);
    fireEvent.click(within(limited).getByRole("menuitem", { name: "Section here" }));
    await settle();
    expect(view.appearance.clip).toEqual({ normal: [0, 0, 1], offset: 10 });
    design.close();
  });
});

test("a list button opens its actions by keyboard and a rebuild closes the old menu", async () => {
  await withPopover(async () => {
    const { editor, design, settle } = await edit();
    const page = within(editor);
    const body = page.getByRole("button", { name: "Plate", hidden: true });
    editor.requestParts("body");
    fireEvent.keyDown(body, { key: "Enter" });
    expect(page.queryByRole("menu")).toBeNull();
    fireEvent.keyDown(body, { key: "F10", shiftKey: true });
    await settle();
    const first = page.getByRole("menuitem", { name: "Select body" });
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(first, { key: "Tab" });
    await settle();
    expect(page.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(body);

    fireEvent.contextMenu(body, { clientX: 30, clientY: 20 });
    await settle();
    expect(page.getByRole("menu")).not.toBeNull();
    fireEvent.pointerDown(editor);
    await settle();
    expect(page.queryByRole("menu")).toBeNull();

    fireEvent.contextMenu(body, { clientX: 30, clientY: 20 });
    await settle();
    const before = design.drawing.selection.models;
    await design.run({ type: "parameter.change", parameter: "p_width", value: "60 mm" });
    await waitFor(() => expect(design.drawing.selection.models).not.toBe(before));
    expect(page.queryByRole("menu")).toBeNull();
    design.close();
  });
});
