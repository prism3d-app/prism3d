import { expect, mock, spyOn, test } from "bun:test";
import { bodyId, type Camera, type ViewportBox, type ViewportClick, type ViewportPoint } from "../index";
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

test("the mounted viewport draws a supplied appearance and returns to the default when cleared", async () => {
  const view = new ViewportView();
  const frames: FrameRequestCallback[] = [];
  const request = spyOn(globalThis, "requestAnimationFrame").mockImplementation((draw) => frames.push(draw));
  const template = document.createElement("canvas");
  const { context, gl, webgl } = graphics(template);
  const getContext = spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(webgl);
  const paint = () => {
    for (const draw of frames.splice(0)) draw(0);
  };
  view.appearance = { clip: { normal: [0, 0, 1], offset: 7 }, seeThrough: true };
  document.body.append(view);
  try {
    await next(view);
    const canvas = view.querySelector("canvas");
    if (!canvas) throw new Error("Missing canvas");
    Object.defineProperties(canvas, { clientWidth: { value: 900 }, clientHeight: { value: 600 } });
    paint();
    expect(gl.uniform4f).toHaveBeenLastCalledWith("section", 0, 0, 1, 7);
    expect(gl.depthMask.mock.calls).toEqual([[false], [true]]);
    view.appearance = {};
    await next(view);
    paint();
    expect(gl.uniform4f).toHaveBeenLastCalledWith("section", 0, 0, 0, 0);
  } finally {
    view.remove();
    getContext.mockRestore();
    context.mockRestore();
    request.mockRestore();
  }
});

test("the camera published to a parent agrees with the viewport during mount, navigation and Fit", async () => {
  const view = new ViewportView();
  const owner = document.createElement("div");
  const cameras: Camera[] = [];
  owner.addEventListener("viewport-camera", ({ detail }) => cameras.push(detail));
  const getContext = spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  view.fitBounds = [
    [30, 0, 0],
    [50, 20, 0],
  ];
  owner.append(view);
  document.body.append(owner);
  try {
    await next(view);
    const canvas = view.querySelector("canvas");
    if (!canvas) throw new Error("Missing canvas");
    expect(cameras.at(-1)).toBe(view.camera);
    Object.defineProperties(canvas, { clientWidth: { value: 900 }, clientHeight: { value: 600 } });
    canvas.dispatchEvent(new KeyboardEvent("keydown", { key: "1", cancelable: true }));
    expect(cameras.at(-1)?.angles).toEqual([-Math.PI / 2, Math.PI / 2]);
    view.fit();
    expect(cameras.at(-1)).toBe(view.camera);
    expect(cameras.at(-1)?.target).toEqual([40, 10, 0]);
    expect(view.sight?.place([40, 10, 0]).slice(0, 2)).toEqual([450, 300]);
  } finally {
    owner.remove();
    getContext.mockRestore();
  }
});

test("app-owned tools keep their node and focus when leaving the Views chooser, and can be removed", async () => {
  const view = new ViewportView();
  const tools = document.createElement("button");
  const panel = document.createElement("aside");
  const pressed = mock();
  tools.textContent = "Section";
  tools.addEventListener("click", pressed);
  view.tools = tools;
  view.toolPanel = panel;
  const getContext = spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  document.body.append(view);
  try {
    await next(view);
    expect(button(view, "Section")).toBe(tools);
    expect(view.querySelector("aside")).toBe(panel);
    button(view, "Views").click();
    await next(view);
    expect(button(view, "Views").getAttribute("aria-expanded")).toBe("true");
    tools.focus();
    await next(view);
    expect(button(view, "Views").getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(tools);
    tools.click();
    expect(pressed).toHaveBeenCalledTimes(1);
    view.tools = undefined;
    view.toolPanel = undefined;
    await next(view);
    expect(tools.isConnected).toBe(false);
    expect(panel.isConnected).toBe(false);
  } finally {
    view.remove();
    getContext.mockRestore();
  }
});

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
    expect(view.dragMode).toBe("orbit");
    button(view, "Pan").click();
    await next(view);
    expect(button(view, "Pan").getAttribute("aria-pressed")).toBe("true");
    expect(view.dragMode).toBe("pan");
    button(view, "Orbit").click();
    expect(view.dragMode).toBe("orbit");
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

async function gestures(boxSelection?: boolean, partContext?: boolean) {
  const view = new ViewportView();
  if (boxSelection !== undefined) view.boxSelection = boxSelection;
  if (partContext !== undefined) view.partContext = partContext;
  const parent = document.createElement("div");
  const boxes: (ViewportBox | undefined)[] = [];
  const clicks: ViewportClick[] = [];
  parent.addEventListener("viewport-box", ({ detail }) => boxes.push(detail));
  parent.addEventListener("viewport-click", ({ detail }) => clicks.push(detail));
  parent.append(view);
  document.body.append(parent);
  await next(view);
  const canvas = view.querySelector("canvas");
  if (!canvas) throw new Error("Missing canvas");
  canvas.setPointerCapture = mock();
  canvas.releasePointerCapture = mock();
  canvas.getBoundingClientRect = () => new DOMRect(100, 50, 900, 600);
  const pointer = (type: string, options: PointerEventInit = {}) =>
    canvas.dispatchEvent(new PointerEvent(type, { pointerId: 1, clientX: 150, clientY: 80, ...options }));
  const key = (key: string, options: KeyboardEventInit = {}) =>
    canvas.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...options }));
  return { canvas, view, boxes, clicks, parent, pointer, key };
}

test("Shift-drag navigates by default and an unmodified drag navigates even with box selection", async () => {
  const { view, pointer, boxes, clicks } = await gestures();
  const original = view.camera;
  pointer("pointerdown", { shiftKey: true });
  pointer("pointermove", { clientX: 180, shiftKey: true });
  pointer("pointerup", { clientX: 180, shiftKey: true });
  pointer("click", { clientX: 180, shiftKey: true, detail: 1 });
  expect(view.camera.angles).not.toEqual(original.angles);
  const orbited = view.camera;
  view.boxSelection = true;
  await next(view);
  pointer("pointerdown");
  pointer("pointermove", { clientX: 180, shiftKey: true });
  pointer("pointerup", { clientX: 180, shiftKey: true });
  pointer("click", { clientX: 180, shiftKey: true, detail: 1 });
  expect(view.camera.angles).not.toEqual(orbited.angles);
  expect(boxes).toEqual([]);
  expect(clicks).toEqual([]);
});

test("a short Shift press is still a Shift-click when box selection is enabled", async () => {
  const { view, pointer, boxes, clicks } = await gestures(true);
  const original = view.camera;
  pointer("pointerdown", { shiftKey: true });
  pointer("pointermove", { clientX: 152, shiftKey: true });
  pointer("pointerup", { clientX: 152, shiftKey: true });
  pointer("click", { clientX: 152, shiftKey: true, detail: 1 });
  expect(boxes).toEqual([]);
  expect(clicks).toEqual([{ x: 52, y: 30, pointer: "mouse", isShift: true, count: 1 }]);
  expect(view.camera).toBe(original);
});

test("Shift-drag previews and commits the box in canvas coordinates without moving the camera or clicking", async () => {
  const { view, pointer, boxes, clicks } = await gestures(true);
  const original = view.camera;
  const from: ViewportPoint = { x: 50, y: 30, pointer: "pen" };
  pointer("pointerdown", { pointerType: "pen", shiftKey: true });
  pointer("pointermove", { pointerType: "pen", clientX: 143 });
  expect(boxes).toEqual([]);
  pointer("pointermove", { pointerType: "pen", clientX: 142 });
  pointer("pointermove", { pointerType: "pen", clientX: 130, clientY: 70 });
  pointer("pointerup", { pointerType: "pen", pointerId: 2 });
  expect(boxes).toEqual([
    { from, to: { x: 42, y: 30, pointer: "pen" }, done: false },
    { from, to: { x: 30, y: 20, pointer: "pen" }, done: false },
  ]);
  pointer("pointerup", { pointerType: "pen", clientX: 95, clientY: 45 });
  pointer("lostpointercapture");
  pointer("click", { clientX: 95, clientY: 45, detail: 1 });
  expect(boxes).toHaveLength(3);
  expect(boxes.at(-1)).toEqual({ from, to: { x: -5, y: -5, pointer: "pen" }, done: true });
  expect(clicks).toEqual([]);
  expect(view.camera).toBe(original);
});

test.each(["Escape", "pointercancel", "lostpointercapture"])(
  "%s clears a selection box without a commit or click, and the next press can click",
  async (cancel) => {
    const { pointer, key, boxes, clicks } = await gestures(true);
    pointer("pointerdown", { shiftKey: true });
    pointer("pointermove", { clientX: 180 });
    if (cancel === "Escape") expect(key(cancel)).toBe(false);
    else pointer(cancel);
    pointer("pointerup", { clientX: 185 });
    pointer("click", { clientX: 185, detail: 1 });
    expect(boxes).toEqual([
      { from: { x: 50, y: 30, pointer: "mouse" }, to: { x: 80, y: 30, pointer: "mouse" }, done: false },
      undefined,
    ]);
    expect(clicks).toEqual([]);
    pointer("pointerdown");
    pointer("pointerup");
    pointer("click", { detail: 1 });
    expect(clicks).toEqual([{ x: 50, y: 30, pointer: "mouse", isShift: false, count: 1 }]);
  },
);

test("turning off box selection during a gesture clears it and restores Shift-drag navigation", async () => {
  const { view, pointer, boxes, clicks } = await gestures(true);
  pointer("pointerdown", { shiftKey: true });
  pointer("pointermove", { clientX: 180, shiftKey: true });
  view.boxSelection = false;
  await next(view);
  pointer("pointerup", { clientX: 190, shiftKey: true });
  pointer("click", { clientX: 190, shiftKey: true, detail: 1 });
  expect(boxes).toHaveLength(2);
  expect(boxes[1]).toBeUndefined();
  expect(clicks).toEqual([]);
  const original = view.camera;
  pointer("pointerdown", { shiftKey: true });
  pointer("pointermove", { clientX: 180, shiftKey: true });
  pointer("pointerup", { clientX: 190, shiftKey: true });
  expect(view.camera.angles).not.toEqual(original.angles);
  expect(boxes).toHaveLength(2);
});

test("a Shift release beyond the drag threshold commits even without an intermediate move event", async () => {
  const { pointer, boxes, clicks } = await gestures(true);
  pointer("pointerdown", { shiftKey: true });
  pointer("pointerup", { clientY: 90, shiftKey: true });
  pointer("click", { clientY: 90, shiftKey: true, detail: 1 });
  expect(boxes).toEqual([
    { from: { x: 50, y: 30, pointer: "mouse" }, to: { x: 50, y: 40, pointer: "mouse" }, done: true },
  ]);
  expect(clicks).toEqual([]);
});

test("only an enabled and handled canvas context request suppresses the native menu", async () => {
  const { canvas, parent, pointer, view } = await gestures();
  const points: ViewportPoint[] = [];
  parent.addEventListener("viewport-context", (event) => {
    points.push(event.detail);
    if (event.detail.x === 620) event.preventDefault();
  });
  const context = { button: 2, clientX: 720, clientY: 250, pointerType: "pen", cancelable: true };
  expect(pointer("contextmenu", context)).toBe(true);
  expect(points).toEqual([]);
  view.partContext = true;
  await next(view);
  pointer("pointermove", { clientX: 180 });
  expect(pointer("contextmenu", context)).toBe(false);
  expect(pointer("contextmenu", { ...context, clientX: 700 })).toBe(true);
  expect(canvas.dispatchEvent(new MouseEvent("contextmenu", { ...context, clientX: 710 }))).toBe(true);
  expect(points).toEqual([
    { x: 620, y: 200, pointer: "pen" },
    { x: 600, y: 200, pointer: "pen" },
    { x: 610, y: 200, pointer: "mouse" },
  ]);
});

test.each([
  ["ContextMenu", {}],
  ["F10", { shiftKey: true }],
] satisfies [string, KeyboardEventInit][])(
  "%s opens a handled keyboard context request at the canvas center",
  async (shortcut, options) => {
    const { canvas, key, parent } = await gestures(false, true);
    const points: ViewportPoint[] = [];
    parent.addEventListener("viewport-context", (event) => {
      points.push(event.detail);
      event.preventDefault();
    });
    canvas.focus();
    expect(key(shortcut, options)).toBe(false);
    expect(points).toEqual([{ x: 450, y: 300, pointer: "mouse" }]);
  },
);
