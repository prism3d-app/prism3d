import { type StandardView, VIEWS } from "./camera";

export type DragMode = "orbit" | "pan";
const KEY_ORBIT_PIXELS = 16;
const KEY_PAN_PIXELS = 24;
const WHEEL_IDLE_MS = 140;
const ZOOM_STEP = 1.2;
/** A hand moves this much, in CSS pixels, without meaning to drag. A pen or finger moves more. */
const STILL = { mouse: 3, pen: 8, touch: 8 };

const arrows: Readonly<Record<string, readonly [number, number]>> = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, -1],
  ArrowDown: [0, 1],
};

/** Where a pointer is, in CSS pixels from the left and top of the canvas. */
export interface ViewportPoint {
  readonly x: number;
  readonly y: number;
  readonly pointer: "mouse" | "pen" | "touch";
}

/** The primary button was pressed and let go without a drag. */
export interface ViewportClick extends ViewportPoint {
  readonly isShift: boolean;
  /** 2 for the second of a double-click. */
  readonly count: number;
}

declare global {
  interface HTMLElementEventMap {
    /** True while the camera moves. */
    "viewport-motion": CustomEvent<boolean>;
    "viewport-point": CustomEvent<ViewportPoint | undefined>;
    "viewport-click": CustomEvent<ViewportClick>;
  }
}

interface Actions {
  readonly orbit: (x: number, y: number) => void;
  readonly pan: (x: number, y: number) => void;
  readonly zoom: (factor: number) => void;
  readonly view: (view: StandardView) => void;
  readonly reset: () => void;
  readonly fit: () => void;
  readonly openViews: () => boolean;
  readonly moving: (active: boolean) => void;
  /** Undefined when nothing is pointed at: the pointer left, or it drags. */
  readonly point: (at: ViewportPoint | undefined) => void;
  readonly click: (click: ViewportClick) => void;
}

function arrow(event: KeyboardEvent, actions: Actions) {
  const direction = Object.hasOwn(arrows, event.key) ? arrows[event.key] : undefined;
  if (!direction) return false;
  const [x, y] = direction;
  if (event.shiftKey) actions.pan(x * KEY_PAN_PIXELS, y * KEY_PAN_PIXELS);
  else actions.orbit(x * KEY_ORBIT_PIXELS, y * KEY_ORBIT_PIXELS);
  return true;
}

function keyboard(event: KeyboardEvent, actions: Actions) {
  if (event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey) return false;
  if (arrow(event, actions)) return true;
  const { key } = event;
  if (key === "+" || key === "=") actions.zoom(ZOOM_STEP);
  else if (key === "-") actions.zoom(1 / ZOOM_STEP);
  else if (key === "v") return actions.openViews();
  else if (key === "z") actions.fit();
  else if (key === "0") actions.reset();
  else {
    const view = /^[1-6]$/.test(key) && VIEWS[Number(key)];
    if (!view) return false;
    actions.view(view);
  }
  return true;
}

function usesWheelNotches({ deltaX, deltaY, deltaMode }: WheelEvent) {
  // Browsers expose pinch as Ctrl+wheel, but have no mouse-vs-trackpad flag. Line/page
  // units and common discrete pixel steps are wheel zoom; continuous pixel deltas pan.
  return deltaMode !== 0 || (deltaX === 0 && (deltaY % 100 === 0 || deltaY % 120 === 0));
}

function wheel(event: WheelEvent, actions: Actions) {
  const { deltaX, deltaY, deltaMode, ctrlKey } = event;
  if (ctrlKey || usesWheelNotches(event)) {
    const pixels = deltaY * (deltaMode === 1 ? 16 : deltaMode === 2 ? 100 : 1);
    actions.zoom(Math.exp(-Math.max(-300, Math.min(300, pixels)) / (ctrlKey ? 100 : 500)));
  } else actions.pan(-deltaX, -deltaY);
}

interface Drag {
  readonly id: number;
  readonly mode: DragMode;
  x: number;
  y: number;
  /** How far it may still go and count as a click. */
  still: number;
}

const kindOf = ({ pointerType }: PointerEvent) =>
  pointerType === "pen" || pointerType === "touch" ? pointerType : "mouse";

export class ViewportInput {
  readonly #listeners = new AbortController();
  #drag: Drag | undefined;
  /** What was pressed last, until it turns out to be a drag. */
  #pressed: ViewportPoint["pointer"] | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #moving = false;
  mode: DragMode = "orbit";

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly actions: Actions,
  ) {
    const { signal } = this.#listeners;
    canvas.addEventListener("pointerdown", this.#down, { signal });
    canvas.addEventListener("pointermove", this.#move, { signal });
    canvas.addEventListener("pointerup", this.#end, { signal });
    canvas.addEventListener("pointercancel", this.#end, { signal });
    canvas.addEventListener("lostpointercapture", this.#end, { signal });
    canvas.addEventListener("pointerleave", this.#leave, { signal });
    canvas.addEventListener("click", this.#click, { signal });
    canvas.addEventListener("wheel", this.#wheel, { signal, passive: false });
    canvas.addEventListener("keydown", this.#key, { signal });
  }

  #activity(active: boolean) {
    if (active === this.#moving) return;
    this.#moving = active;
    this.actions.moving(active);
  }

  #pulse() {
    this.#activity(true);
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      if (!this.#drag) this.#activity(false);
    }, WHEEL_IDLE_MS);
  }

  #down = (event: PointerEvent) => {
    this.#pressed = undefined;
    if (event.defaultPrevented || this.#drag || (event.button !== 0 && event.button !== 1)) return;
    event.preventDefault();
    this.canvas.focus({ preventScroll: true });
    this.canvas.setPointerCapture(event.pointerId);
    const isPrimary = event.button === 0;
    const kind = kindOf(event);
    if (isPrimary) this.#pressed = kind;
    this.#drag = {
      id: event.pointerId,
      mode: isPrimary ? this.mode : "pan",
      x: event.clientX,
      y: event.clientY,
      still: isPrimary ? STILL[kind] : 0,
    };
  };

  #placeOf({ clientX, clientY }: MouseEvent, pointer: ViewportPoint["pointer"]): ViewportPoint {
    const { left, top } = this.canvas.getBoundingClientRect();
    return { x: clientX - left, y: clientY - top, pointer };
  }

  #leave = () => this.actions.point(undefined);

  /** The browser counts the clicks of a double-click. It sends one after a drag as well. */
  #click = (event: MouseEvent) => {
    const pointer = this.#pressed;
    if (event.button !== 0 || !pointer) return;
    this.actions.click({ ...this.#placeOf(event, pointer), isShift: event.shiftKey, count: event.detail });
  };

  #move = (event: PointerEvent) => {
    const drag = this.#drag;
    if (!drag) return this.actions.point(this.#placeOf(event, kindOf(event)));
    if (drag.id !== event.pointerId) return;
    const x = event.clientX - drag.x;
    const y = event.clientY - drag.y;
    if ((!x && !y) || Math.hypot(x, y) < drag.still) return;
    if (drag.still) this.actions.point(undefined);
    drag.still = 0;
    this.#pressed = undefined;
    drag.x = event.clientX;
    drag.y = event.clientY;
    this.#activity(true);
    this.actions[drag.mode](x, y);
  };

  #end = ({ pointerId }: PointerEvent) => {
    if (this.#drag?.id !== pointerId) return;
    this.#drag = undefined;
    if (this.#timer === undefined) this.#activity(false);
  };

  #wheel = (event: WheelEvent) => {
    if (event.defaultPrevented || (!event.deltaX && !event.deltaY)) return;
    event.preventDefault();
    this.#pulse();
    wheel(event, this.actions);
  };

  #key = (event: KeyboardEvent) => {
    if (!keyboard(event, this.actions)) return;
    event.preventDefault();
    if (event.key !== "v") this.#pulse();
  };

  dispose() {
    this.#listeners.abort();
    clearTimeout(this.#timer);
    const id = this.#drag?.id;
    if (id !== undefined && this.canvas.hasPointerCapture(id)) this.canvas.releasePointerCapture(id);
    this.#activity(false);
  }
}
