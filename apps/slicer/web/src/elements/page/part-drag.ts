import type { BodyId, Sight, Transform, Vector } from "@prism3d/shared/viewport";
import type { ViewportView } from "@prism3d/shared/viewport-view";
import { type CanvasPoint, dragInPlate } from "../../placement/drag-plane";

export interface DirectMove {
  current(): boolean;
  preview(delta: Vector): Transform | undefined;
  commit(delta: Vector): void;
}

type DragView = Pick<ViewportView, "addEventListener" | "dragMode" | "sight">;
type Start = {
  readonly canvas: HTMLCanvasElement;
  readonly id: number;
  readonly body: BodyId;
  readonly from: CanvasPoint;
  readonly sight: Sight;
  readonly threshold: number;
};
type Drag = Start & { move: DirectMove | undefined; delta?: Vector; crossed?: true };
type Actions = {
  hit(sight: Sight, at: CanvasPoint): BodyId | undefined;
  select(body: BodyId): void;
  begin(body: BodyId): DirectMove | undefined;
  redraw(): void;
};

function point(event: PointerEvent, canvas: HTMLCanvasElement): CanvasPoint {
  const { left, top } = canvas.getBoundingClientRect();
  return [event.clientX - left, event.clientY - top];
}

function plainPress({ isPrimary, defaultPrevented, button, shiftKey, altKey, ctrlKey, metaKey }: PointerEvent) {
  return isPrimary && !defaultPrevented && button === 0 && !shiftKey && !altKey && !ctrlKey && !metaKey;
}

/** Claim only a primary press on an editable mesh. Empty-space gestures stay with the shared camera. */
export class PartDrag {
  readonly #listeners = new AbortController();
  #drag: Drag | undefined;
  #draft: Transform | undefined;

  constructor(
    private readonly view: DragView,
    private readonly actions: Actions,
  ) {
    const options = { capture: true, signal: this.#listeners.signal };
    view.addEventListener("pointerdown", this.#down, options);
    view.addEventListener("pointermove", this.#move, options);
    view.addEventListener("pointerup", this.#up, options);
    view.addEventListener("pointercancel", this.#lost, options);
    view.addEventListener("lostpointercapture", this.#lost, options);
    view.addEventListener("wheel", this.#wheel, { ...options, passive: false });
    view.addEventListener("viewport-camera", this.#camera, options);
  }

  get active() {
    return !!this.#drag;
  }

  get draft() {
    return this.#draft;
  }

  #down = (event: PointerEvent) => {
    const { target } = event;
    if (!plainPress(event) || this.#drag || this.view.dragMode !== "orbit" || !(target instanceof HTMLCanvasElement))
      return;
    const sight = this.view.sight;
    if (!sight) return;
    const from = point(event, target);
    const body = this.actions.hit(sight, from);
    if (!body) return;
    event.preventDefault();
    target.focus({ preventScroll: true });
    target.setPointerCapture(event.pointerId);
    this.#drag = {
      canvas: target,
      sight,
      body,
      from,
      id: event.pointerId,
      move: undefined,
      threshold: event.pointerType === "mouse" ? 3 : 8,
    };
  };

  #move = (event: PointerEvent) => {
    const drag = this.#drag;
    if (!drag || drag.id !== event.pointerId) return;
    const to = point(event, drag.canvas);
    if (!drag.crossed) this.#start(drag, to);
    if (!drag.move) return;
    if (!drag.move.current()) {
      this.cancel();
      return;
    }
    drag.delta = dragInPlate(drag.sight, drag.from, to);
    this.#draft = drag.move.preview(drag.delta);
    this.actions.redraw();
  };

  #start(drag: Drag, to: CanvasPoint) {
    if (Math.hypot(to[0] - drag.from[0], to[1] - drag.from[1]) < drag.threshold) return;
    drag.crossed = true;
    drag.move = this.actions.begin(drag.body);
  }

  #up = (event: PointerEvent) => {
    const drag = this.#drag;
    if (!drag || drag.id !== event.pointerId) return;
    this.#move(event);
    if (this.#drag !== drag) return;
    const { delta, body, crossed, move } = drag;
    const changed = delta?.some((axis) => Math.abs(axis) > 1e-6);
    this.cancel();
    if (!crossed) this.actions.select(body);
    else if (changed && delta) move?.commit(delta);
  };

  #lost = (event: PointerEvent) => {
    if (event.pointerId === this.#drag?.id) this.cancel();
  };

  #wheel = (event: WheelEvent) => {
    if (this.active) event.preventDefault();
  };

  #camera = () => {
    if (this.#drag && this.#drag.sight !== this.view.sight) this.cancel();
  };

  cancel() {
    const drag = this.#drag;
    if (!drag) return false;
    this.#drag = this.#draft = undefined;
    if (drag.canvas.hasPointerCapture(drag.id)) drag.canvas.releasePointerCapture(drag.id);
    this.actions.redraw();
    return true;
  }

  dispose() {
    this.#listeners.abort();
    this.cancel();
  }
}
