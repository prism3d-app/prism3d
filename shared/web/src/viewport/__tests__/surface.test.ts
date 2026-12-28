import { expect, mock, spyOn, test } from "bun:test";
import { bodyId } from "../index";
import { ViewportView } from "../surface";
import { graphics } from "./gl";

if (!customElements.get("viewport-view")) customElements.define("viewport-view", ViewportView);

const next = async (view: ViewportView) => {
  await view.updateComplete;
  await view.updateComplete;
};

function button(view: ViewportView, name: string) {
  const found = [...view.querySelectorAll("button")].find(
    (button) => button.getAttribute("aria-label") === name || button.textContent?.trim() === name,
  );
  if (!found) throw new Error(`No ${name} button`);
  return found;
}

test("the dock, chooser and keyboard all navigate the same camera, and focus returns to Views", async () => {
  const view = new ViewportView();
  const getContext = spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  try {
    view.label = "Model in millimetres";
    document.body.append(view);
    await next(view);
    const canvas = view.querySelector("canvas");
    if (!canvas) throw new Error("Missing canvas");
    expect(canvas.getAttribute("aria-label")).toBe("Model in millimetres");
    expect(view.querySelector("p[role=status]")?.textContent).toBe("3D preview is unavailable.");
    button(view, "Pan").click();
    await next(view);
    expect(button(view, "Pan").getAttribute("aria-pressed")).toBe("true");
    button(view, "Orbit").click();
    button(view, "Fit").click();
    button(view, "Zoom in").click();
    button(view, "Zoom out").click();
    button(view, "Reset").click();
    button(view, "Views").click();
    await next(view);
    expect(button(view, "Views").getAttribute("aria-expanded")).toBe("true");
    const current = view.querySelector("button[aria-current=true]");
    if (!(current instanceof HTMLButtonElement)) throw new Error("Missing current view");
    expect(document.activeElement).toBe(current);
    current.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
    const top = document.activeElement;
    if (!(top instanceof HTMLButtonElement)) throw new Error("Missing next view");
    expect(top.getAttribute("aria-current")).toBe("false");
    top.click();
    await next(view);
    expect(button(view, "Views").getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(button(view, "Views"));
    canvas.focus();
    canvas.dispatchEvent(new KeyboardEvent("keydown", { key: "v", bubbles: true, cancelable: true }));
    await next(view);
    expect(document.activeElement?.getAttribute("aria-current")).toBe("true");
    document.activeElement?.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
    await next(view);
    expect(button(view, "Views").getAttribute("aria-expanded")).toBe("false");
    const dialog = view.querySelector("dialog");
    if (!dialog) throw new Error("Missing help");
    const show = spyOn(dialog, "showModal");
    button(view, "View controls").click();
    expect(show).toHaveBeenCalledTimes(1);
    view.remove();
    document.body.append(view);
    await next(view);
    expect(canvas.isConnected).toBe(false);
    expect(view.querySelectorAll("canvas")).toHaveLength(1);
  } finally {
    view.remove();
    getContext.mockRestore();
  }
});

test("input reports start and end without claiming to edit the supplied draw data", async () => {
  const view = new ViewportView();
  const getContext = spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  const moving = mock();
  view.addEventListener("viewport-motion", moving);
  const points = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  view.bodies = [{ id: bodyId("one"), geometry: { points } }];
  document.body.append(view);
  try {
    await next(view);
    const canvas = view.querySelector("canvas");
    if (!canvas) throw new Error("Missing canvas");
    canvas.setPointerCapture = mock();
    canvas.releasePointerCapture = mock();
    canvas.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 1 }));
    canvas.dispatchEvent(new PointerEvent("pointermove", { pointerId: 1, clientX: 70 }));
    canvas.dispatchEvent(new PointerEvent("pointerup", { pointerId: 1 }));
    expect(moving.mock.calls.map(([event]) => event.detail)).toEqual([true, false]);
    expect(points).toEqual(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]));
  } finally {
    view.remove();
    getContext.mockRestore();
  }
});

test("invalid and excessive geometry report an error, and another body can be shown", async () => {
  const view = new ViewportView();
  const template = document.createElement("canvas");
  const { context, webgl } = graphics(template);
  // Use the same fake GL platform for the fresh canvas inserted by the element.
  const getContext = spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(webgl);
  document.body.append(view);
  try {
    await next(view);
    view.bodies = [{ id: bodyId("wrong"), geometry: { points: new Float32Array(0) } }];
    await next(view);
    expect(view.querySelector("[role=status]")).not.toBeNull();
    view.bodies = new Array(2_049).fill(view.bodies[0]);
    await next(view);
    expect(view.querySelector("[role=status]")).not.toBeNull();
    view.bodies = [{ id: bodyId("one"), geometry: { points: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]) } }];
    await next(view);
    expect(view.querySelector("[role=status]")).toBeNull();
    const canvas = view.querySelector("canvas");
    if (!canvas) throw new Error("Missing canvas");
    Object.defineProperties(canvas, { clientWidth: { value: 900 }, clientHeight: { value: 600 } });
    const dock = view.querySelector(".viewport-view-dock");
    if (!(dock instanceof HTMLElement)) throw new Error("Missing dock");
    canvas.getBoundingClientRect = () => new DOMRect(0, 0, 900, 600);
    dock.getBoundingClientRect = () => new DOMRect(250, 530, 400, 48);
    view.fit();
    expect(view.camera.offset).toEqual([0, 35]);
  } finally {
    view.remove();
    getContext.mockRestore();
    context.mockRestore();
  }
});
