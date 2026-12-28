import { expect, mock, spyOn, test } from "bun:test";
import { bodyId } from "../index";
import { ViewportView } from "../surface";

customElements.define("viewport-view", ViewportView);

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
    expect(top.textContent).toContain("Top");
    top.click();
    await next(view);
    expect(button(view, "Views").getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(button(view, "Views"));
    canvas.focus();
    canvas.dispatchEvent(new KeyboardEvent("keydown", { key: "v", bubbles: true, cancelable: true }));
    await next(view);
    expect(document.activeElement?.textContent).toContain("Top · Current");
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
