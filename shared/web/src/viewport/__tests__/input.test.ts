import { expect, mock, test } from "bun:test";
import { ViewportInput } from "../input";

function input() {
  const canvas = document.createElement("canvas");
  canvas.tabIndex = 0;
  document.body.append(canvas);
  canvas.setPointerCapture = mock();
  canvas.releasePointerCapture = mock();
  canvas.hasPointerCapture = () => true;
  const actions = {
    orbit: mock(),
    pan: mock(),
    zoom: mock(),
    view: mock(),
    fit: mock(),
    reset: mock(),
    openViews: mock(() => true),
    moving: mock(),
    point: mock(),
    click: mock(),
    box: mock(),
    context: mock(() => false),
  };
  const navigation = new ViewportInput(canvas, actions);
  const press = (key: string, modifiers: KeyboardEventInit = {}) => {
    const event = new KeyboardEvent("keydown", { key, cancelable: true, ...modifiers });
    canvas.dispatchEvent(event);
    return event.defaultPrevented;
  };
  const pointer = (type: string, options: PointerEventInit = {}) =>
    canvas.dispatchEvent(new PointerEvent(type, { pointerId: 7, cancelable: true, ...options }));
  const wheel = (options: WheelEventInit) => {
    const event = new WheelEvent("wheel", { cancelable: true, ...options });
    // Happy DOM's WheelEvent does not forward modifier keys from its init dictionary.
    Object.defineProperty(event, "ctrlKey", { value: options.ctrlKey });
    return canvas.dispatchEvent(event);
  };
  const click = (options: MouseEventInit = {}) => canvas.dispatchEvent(new MouseEvent("click", options));
  return { canvas, actions, navigation, press, pointer, wheel, click };
}

test("navigation is scoped to the canvas and leaves browser and editing shortcuts alone", () => {
  const { actions, navigation, press } = input();
  try {
    expect(press("ArrowUp")).toBe(true);
    expect(press("ArrowRight", { shiftKey: true })).toBe(true);
    expect(press("-")).toBe(true);
    expect(press("+")).toBe(true);
    expect(press("v")).toBe(true);
    expect(press("0")).toBe(true);
    expect(press("1")).toBe(true);
    expect(press("z")).toBe(true);
    expect(press("z", { ctrlKey: true })).toBe(false);
    expect(press("z", { metaKey: true })).toBe(false);
    expect(press("Tab")).toBe(false);
    expect(press("Shift")).toBe(false);
    expect(actions.orbit).toHaveBeenCalledWith(0, -16);
    expect(actions.pan).toHaveBeenCalledWith(24, 0);
    expect(actions.view).toHaveBeenCalledWith("top");
    expect(actions.openViews).toHaveBeenCalledTimes(1);
    expect(actions.reset).toHaveBeenCalledTimes(1);
    expect(actions.fit).toHaveBeenCalledTimes(1);
    expect(actions.zoom).toHaveBeenCalledTimes(2);
  } finally {
    navigation.dispose();
  }
  expect(press("ArrowUp")).toBe(false);
});

test("primary and middle drags keep working across the canvas, with balanced motion events", () => {
  const { actions, canvas, navigation, pointer } = input();
  pointer("pointerdown", { button: 2 });
  pointer("pointermove", { clientX: 15 });
  expect(actions.orbit).not.toHaveBeenCalled();
  pointer("pointerdown");
  expect(canvas.setPointerCapture).toHaveBeenCalledWith(7);
  pointer("pointermove", { pointerId: 8, clientX: 12 });
  pointer("pointermove");
  pointer("pointermove", { clientX: 15, clientY: -5 });
  pointer("pointercancel");
  expect(actions.orbit).toHaveBeenCalledTimes(1);
  expect(actions.orbit).toHaveBeenCalledWith(15, -5);
  expect(actions.moving.mock.calls).toEqual([[true], [false]]);
  pointer("pointerdown", { button: 1 });
  pointer("pointermove", { clientY: 8 });
  pointer("lostpointercapture");
  navigation.mode = "pan";
  pointer("pointerdown");
  pointer("pointermove", { clientX: 4 });
  expect(actions.pan.mock.calls).toEqual([
    [0, 8],
    [4, 0],
  ]);
  navigation.dispose();
  expect(canvas.releasePointerCapture).toHaveBeenCalledWith(7);
  expect(actions.moving.mock.calls).toEqual([[true], [false], [true], [false], [true], [false]]);
});

test("continuous two-finger deltas pan, discrete wheel deltas and pinch zoom", () => {
  const { actions, navigation, wheel } = input();
  try {
    expect(wheel({})).toBe(true);
    expect(wheel({ deltaX: 2.5, deltaY: -7.25 })).toBe(false);
    expect(wheel({ deltaMode: 1, deltaY: 3 })).toBe(false);
    expect(wheel({ deltaMode: 2, deltaY: 1 })).toBe(false);
    expect(wheel({ deltaY: -100 })).toBe(false);
    expect(wheel({ deltaY: 8, ctrlKey: true })).toBe(false);
    expect(actions.pan.mock.calls).toEqual([[-2.5, 7.25]]);
    expect(actions.zoom.mock.calls.map(([factor]) => factor > 1)).toEqual([false, false, true, false]);
  } finally {
    navigation.dispose();
  }
});

test("a press that stays in place is a click, with where it was and how many times", () => {
  const { canvas, actions, navigation, pointer, click } = input();
  canvas.getBoundingClientRect = () => new DOMRect(100, 50, 900, 600);
  pointer("pointerdown", { clientX: 130, clientY: 90 });
  pointer("pointermove", { clientX: 132, clientY: 90 });
  pointer("pointerup");
  click({ clientX: 132, clientY: 90, shiftKey: true, detail: 2 });
  expect(actions.click.mock.calls).toEqual([[{ x: 32, y: 40, pointer: "mouse", isShift: true, count: 2 }]]);
  expect(actions.orbit).not.toHaveBeenCalled();
  expect(actions.moving).not.toHaveBeenCalled();
  navigation.dispose();
});

test.each([
  ["mouse", 3],
  ["pen", 8],
  ["touch", 8],
])("a drag with a %s starts at %d pixels, keeps all of its way and is not a click", (pointerType, still) => {
  const { actions, navigation, pointer, click } = input();
  pointer("pointerdown", { pointerType });
  pointer("pointermove", { pointerType, clientX: still - 1 });
  expect(actions.orbit).not.toHaveBeenCalled();
  pointer("pointermove", { pointerType, clientX: still });
  pointer("pointermove", { pointerType, clientX: still + 1 });
  expect(actions.orbit.mock.calls).toEqual([
    [still, 0],
    [1, 0],
  ]);
  expect(actions.point.mock.calls).toEqual([[undefined]]);
  pointer("pointerup");
  click({ detail: 1 });
  expect(actions.click).not.toHaveBeenCalled();
  navigation.dispose();
});

test("only the primary button clicks", () => {
  const { actions, navigation, pointer, click } = input();
  for (const button of [1, 2]) {
    pointer("pointerdown", { button });
    pointer("pointerup");
    click({ button, detail: 1 });
    click({ detail: 1 });
  }
  expect(actions.click).not.toHaveBeenCalled();
  navigation.dispose();
});

test("a pointer that is not pressed says where it is until it leaves", () => {
  const { canvas, actions, navigation, pointer } = input();
  canvas.getBoundingClientRect = () => new DOMRect(100, 50, 900, 600);
  pointer("pointermove", { pointerType: "pen", clientX: 110, clientY: 70 });
  pointer("pointerleave");
  expect(actions.point.mock.calls).toEqual([[{ x: 10, y: 20, pointer: "pen" }], [undefined]]);
  navigation.dispose();
});
