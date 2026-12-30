import { afterEach, expect, test } from "bun:test";
import { BrowserRuntime } from "@prism3d/shared/runtime";
import { ViewportView } from "@prism3d/shared/viewport-view";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import { OtherEngine, raised, sketched, types } from "../../../build/__tests__/steps";
import { EMPTY_DESIGN } from "../../../design/design";
import { LocalWorker } from "../../../open/__tests__/workers";
import { OpenDesign } from "../../../open/open-design";
import { element } from "../editor";

customElements.get("viewport-view") ?? customElements.define("viewport-view", ViewportView);
customElements.get("cad-editor") ?? customElements.define("cad-editor", element);

afterEach(() => document.body.replaceChildren());

async function open() {
  const view = new ViewportView();
  const runtime = new BrowserRuntime({ installed: [{ id: "host", apiBase: "/api/" }], placeElement: async () => view });
  const design = new OpenDesign(
    "Case",
    {
      ...EMPTY_DESIGN,
      steps: [sketched("s_base", "0 mm", "30 mm"), raised("s_plate", "s_base", "10 mm")],
      bodies: [{ id: "s_plate/1", name: "Case" }],
    },
    {},
    () => new LocalWorker({ types, start: async () => new OtherEngine() }),
  );
  const editor = Object.assign(new element(), { runtime, design });
  document.body.append(editor);
  await waitFor(() => expect(view.bodies.map(({ id }) => String(id))).toEqual(["s_plate/1", "s_base"]));
  const canvas = view.querySelector("canvas");
  if (!canvas) throw new Error("Missing viewport canvas");
  Object.defineProperties(canvas, { clientWidth: { value: 900 }, clientHeight: { value: 600 } });
  view.fit();
  const look = within(editor);
  const button = (name: string) => look.getByRole("button", { name });
  const settle = async () => {
    await editor.updateComplete;
    await view.updateComplete;
  };
  const choose = async (name: string) => {
    fireEvent.click(button(name));
    await settle();
  };
  return { editor, view, canvas, design, look, button, settle, choose };
}

test("standard planes, distance errors and flipping only change the appearance", async () => {
  const { view, design, look, choose, settle } = await open();
  const before = design.shown.state;
  await choose("Section");
  expect(view.appearance.clip).toEqual({ normal: [0, -1, 0], offset: -10 });
  expect(view.appearance.caps).toHaveLength(1);
  const card = within(look.getByRole("form", { name: "Section view" }));
  const cut = card.getByRole("combobox", { name: "Cut at" });
  fireEvent.change(cut, { target: { value: "top" } });
  await settle();
  expect(view.appearance.clip).toEqual({ normal: [0, 0, 1], offset: 5 });

  const field = card.getByRole("textbox", { name: "Distance" });
  fireEvent.input(field, { target: { value: "1 deg" } });
  fireEvent.change(field);
  await settle();
  expect(field.getAttribute("aria-invalid")).toBe("true");
  expect(view.appearance.clip?.offset).toBe(5);
  fireEvent.input(field, { target: { value: "-2 mm" } });
  fireEvent.submit(look.getByRole("form", { name: "Section view" }));
  await settle();
  expect(field.getAttribute("aria-invalid")).toBe("false");
  expect(view.appearance.clip?.offset).toBe(2);
  const [cap] = view.appearance.caps ?? [];
  await choose("Flip");
  expect(view.appearance.clip).toEqual({ normal: [0, 0, -1], offset: -2 });
  expect(view.appearance.caps?.[0]).toBe(cap);
  fireEvent.keyDown(field, { key: "Escape" });
  await settle();
  expect(look.queryByRole("form", { name: "Section view" })).toBeNull();
  expect(view.appearance.clip).toBeUndefined();
  expect(design.shown.state).toBe(before);
  design.close();
});

test("a flat face anchors a section on click and hiding the body removes its cap", async () => {
  const { editor, canvas, view, design, button, choose, settle } = await open();
  await choose("Section");
  const topBack: [number, number, number] = [15, 15, 10];
  const at = view.sight?.place(topBack);
  if (!at) throw new Error("Missing sight");
  view.dispatchEvent(
    new CustomEvent("viewport-click", {
      bubbles: true,
      detail: { x: at[0], y: at[1], pointer: "mouse", isShift: false, count: 1 },
    }),
  );
  await settle();
  expect(view.appearance.clip).toEqual({ normal: [0, 0, 1], offset: 10 });
  expect(view.appearance.caps).toHaveLength(0);
  const handle = within(editor).getByRole("button", { name: "Move section plane" });
  fireEvent.keyDown(handle, { key: "ArrowUp" });
  await settle();
  expect(view.appearance.clip?.offset).toBe(9);
  expect(view.appearance.caps).toHaveLength(1);

  const frame = view.appearance;
  const camera = view.camera;
  await choose("See-through");
  expect(button("See-through").getAttribute("aria-pressed")).toBe("true");
  expect(view.appearance.caps).toBe(frame.caps);
  expect(view.camera).toBe(camera);
  design.drawing.setHidden("s_plate/1", true);
  editor.requestUpdate();
  await settle();
  expect(view.appearance.caps).toHaveLength(0);
  expect(view.bodies[0]?.visible).toBe(false);
  expect(view.bodies[1]?.geometry.lines).toBe(true);
  fireEvent.keyDown(canvas, { key: "Escape" });
  await settle();
  expect(view.appearance.clip).toBeUndefined();
  expect(view.appearance.seeThrough).toBe(true);
  expect(view.bodies[0]?.visible).toBe(false);
  design.close();
});
