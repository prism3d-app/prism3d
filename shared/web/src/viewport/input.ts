import type { ViewportInputEvents, ViewportPoint } from "./events";
import { keyboard, type NavigationActions, wheel } from "./navigation";

export type DragMode = "orbit" | "pan";
const WHEEL_IDLE_MS = 140;
/** A hand moves this much, in CSS pixels, without meaning to drag. A pen or finger moves more. */
const STILL = { mouse: 3, pen: 8, touch: 8 };

interface Tracking {
  readonly id: number;
  x: number;
  y: number;
  /** How far it may still go and count as a click. */
  still: number;
}

type BoxDrag = { readonly mode: "box"; readonly from: ViewportPoint };
type Drag = Tracking & ({ readonly mode: DragMode } | BoxDrag);

const kindOf = ({ pointerType }: PointerEvent) =>
  pointerType === "pen" || pointerType === "touch" ? pointerType : "mouse";

function isContextKey({ key, altKey, ctrlKey, metaKey, shiftKey }: KeyboardEvent) {
  return !altKey && !ctrlKey && !metaKey && (key === "ContextMenu" || (key === "F10" && shiftKey));
}

export class ViewportInput {
  readonly #listeners = new AbortController();
  #drag: Drag | undefined;
  /** What was pressed last, until it turns out to be a drag. */
  #pressed: ViewportPoint["pointer"] | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #moving = false;
  #boxSelection = false;
  mode: DragMode = "orbit";
  partContext = false;

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly actions: NavigationActions & ViewportInputEvents,
  ) {
    const { signal } = this.#listeners;
    canvas.addEventListener("pointerdown", this.#down, { signal });
    canvas.addEventListener("pointermove", this.#move, { signal });
    canvas.addEventListener("pointerup", this.#end, { signal });
    canvas.addEventListener("pointercancel", this.#end, { signal });
    canvas.addEventListener("lostpointercapture", this.#end, { signal });
    canvas.addEventListener("pointerleave", this.#leave, { signal });
    canvas.addEventListener("click", this.#click, { signal });
    canvas.addEventListener("contextmenu", this.#context, { signal });
    canvas.addEventListener("wheel", this.#wheel, { signal, passive: false });
    canvas.addEventListener("keydown", this.#key, { signal });
  }

  set boxSelection(enabled: boolean) {
    this.#boxSelection = enabled;
    if (!enabled && this.#drag?.mode === "box") this.#cancelBox(this.#drag.id);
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
      if (!this.#drag || this.#drag.mode === "box") this.#activity(false);
    }, WHEEL_IDLE_MS);
  }

  #down = (event: PointerEvent) => {
    this.#pressed = undefined;
    if (event.defaultPrevented || this.#drag) return;
    const mode = this.#pressMode(event);
    if (!mode) return;
    event.preventDefault();
    this.canvas.focus({ preventScroll: true });
    this.canvas.setPointerCapture(event.pointerId);
    const isPrimary = event.button === 0;
    const kind = kindOf(event);
    if (isPrimary) this.#pressed = kind;
    const tracking: Tracking = {
      id: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      still: isPrimary ? STILL[kind] : 0,
    };
    this.#drag = mode === "box" ? { ...tracking, mode, from: this.#placeOf(event, kind) } : { ...tracking, mode };
  };

  #pressMode({ button, shiftKey }: PointerEvent) {
    if (button === 1) return "pan";
    if (button !== 0) return undefined;
    return shiftKey && this.#boxSelection ? "box" : this.mode;
  }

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

  #context = (event: MouseEvent) => {
    if (!this.partContext || event.defaultPrevented) return;
    const pointer = event instanceof PointerEvent ? kindOf(event) : "mouse";
    if (this.actions.context(this.#placeOf(event, pointer))) event.preventDefault();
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
    if (drag.mode === "box") {
      this.#reportBox(drag, event, false);
      return;
    }
    this.#activity(true);
    this.actions[drag.mode](x, y);
  };

  #reportBox({ from }: BoxDrag, event: PointerEvent, done: boolean) {
    this.actions.box({ from, to: this.#placeOf(event, from.pointer), done });
  }

  #cancelBox(id: number) {
    this.#drag = undefined;
    this.#pressed = undefined;
    if (this.canvas.hasPointerCapture(id)) this.canvas.releasePointerCapture(id);
    this.actions.box(undefined);
  }

  #end = (event: PointerEvent) => {
    const drag = this.#drag;
    if (drag?.id !== event.pointerId) return;
    this.#drag = undefined;
    if (drag.mode === "box") return this.#endBox(drag, event);
    if (this.#timer === undefined) this.#activity(false);
  };

  #endBox(drag: Tracking & BoxDrag, event: PointerEvent) {
    if (event.type !== "pointerup" || event.button !== 0) return this.#cancelBox(drag.id);
    if (Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < drag.still) return;
    this.#pressed = undefined;
    this.#reportBox(drag, event, true);
  }

  #wheel = (event: WheelEvent) => {
    if (event.defaultPrevented || (!event.deltaX && !event.deltaY)) return;
    event.preventDefault();
    this.#pulse();
    wheel(event, this.actions);
  };

  #key = (event: KeyboardEvent) => {
    if (event.defaultPrevented) return;
    if (event.key === "Escape" && this.#drag?.mode === "box") {
      event.preventDefault();
      this.#cancelBox(this.#drag.id);
      return;
    }
    if (this.#contextKey(event)) return;
    if (!keyboard(event, this.actions)) return;
    event.preventDefault();
    if (event.key !== "v") this.#pulse();
  };

  #contextKey(event: KeyboardEvent) {
    if (!this.partContext || !isContextKey(event)) return false;
    const { width, height } = this.canvas.getBoundingClientRect();
    if (this.actions.context({ x: width / 2, y: height / 2, pointer: "mouse" })) event.preventDefault();
    return true;
  }

  dispose() {
    this.#listeners.abort();
    clearTimeout(this.#timer);
    const drag = this.#drag;
    if (drag?.mode === "box") this.#cancelBox(drag.id);
    else if (drag && this.canvas.hasPointerCapture(drag.id)) this.canvas.releasePointerCapture(drag.id);
    this.#activity(false);
  }
}
