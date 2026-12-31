import type { Bounds, Sight, Transform } from "@prism3d/shared/viewport";
import type { ViewportView } from "@prism3d/shared/viewport-view";
import { html, nothing, render, svg } from "lit";
import { correctedBounds } from "../../placement/affine";
import type { PlacementControls } from "./placement-controls";
import { dragStartValue, dragValue, outline, placementHandles } from "./placement-handles";
import type { PlacementAxis, PlacementState } from "./placement-state";

type HandleState = Pick<PlacementState, "mode" | "values" | "preview" | "gesture">;

interface Frame {
  readonly canvas: HTMLCanvasElement;
  readonly sight: Sight;
  readonly bounds: Bounds;
  readonly state: HandleState;
}

type GizmoControls = Pick<PlacementControls, "bounds" | "commitGesture"> & { readonly state: HandleState | undefined };
type GizmoView = Pick<
  ViewportView,
  "ownerDocument" | "addEventListener" | "removeEventListener" | "classList" | "querySelector" | "sight"
>;
type Pixel = readonly [number, number];
interface Drag {
  readonly id: number;
  readonly frame: Frame;
  readonly axis: PlacementAxis;
  readonly start: Pixel;
  readonly value: number;
  last: number;
}

function cursor(event: PointerEvent, canvas: HTMLCanvasElement): Pixel {
  const box = canvas.getBoundingClientRect();
  return [event.clientX - box.left, event.clientY - box.top];
}

function scaleOutline(frame: Frame, bounds: Bounds) {
  const { x, y, width, height } = outline(frame.sight, bounds);
  return svg`<rect x=${x} y=${y} width=${width} height=${height} fill="none" stroke="#B7E7FF" stroke-dasharray="4 4"/>`;
}

/** Gesture feedback is a transient viewport transform. Only pointerup submits a document edit. */
export class PlacementGizmo {
  readonly element: HTMLElement;
  #controls: GizmoControls | undefined;
  #drag: Drag | undefined;
  #draft: Transform | undefined;

  constructor(
    private readonly view: GizmoView,
    private readonly redraw: () => void,
  ) {
    this.element = view.ownerDocument.createElement("div");
    this.element.className = "slicer-page-placement-gizmo";
    view.addEventListener("viewport-camera", this.paint);
  }

  sync(controls: GizmoControls | undefined) {
    this.#controls = controls;
    this.paint();
  }

  get draft() {
    return this.#draft;
  }

  #frame(): Frame | undefined {
    if (this.view.classList.contains("slicer-page-measuring")) return;
    const sight = this.view.sight;
    const canvas = this.view.querySelector("canvas");
    const state = this.#controls?.state;
    const bounds = this.#controls?.bounds;
    return sight && canvas && state && bounds ? { canvas, sight, bounds, state } : undefined;
  }

  paint = (): void => {
    const frame = this.#frame();
    if (this.#drag && (!frame || frame.state !== this.#drag.frame.state)) this.cancel();
    if (!frame) {
      render(nothing, this.element);
      return;
    }
    const { sight, state } = frame;
    const bounds = correctedBounds(frame.bounds, this.#draft) ?? frame.bounds;
    const handles = placementHandles(sight, bounds, state.mode);
    render(
      html`<svg class="slicer-page-placement-projection" aria-hidden="true">
        ${state.mode === "scale" ? scaleOutline(frame, bounds) : nothing}
        ${handles.map(
          ({ axis, color, d }) => svg`<g data-placement-axis=${axis}>
          <path d=${d} stroke=${color} stroke-width="2.5" fill="none"/>
          <path class="slicer-page-placement-handle" d=${d} stroke="transparent" stroke-width="14" fill="none"
            @pointerdown=${(event: PointerEvent) => this.#begin(axis, frame, event)}
            @pointermove=${this.#move} @pointerup=${this.#end}
            @pointercancel=${this.#lost} @lostpointercapture=${this.#lost}/>
        </g>`,
        )}
      </svg>`,
      this.element,
    );
  };

  #begin(axis: PlacementAxis, frame: Frame, event: PointerEvent) {
    if (!event.isPrimary || event.button !== 0 || this.#drag || !(event.currentTarget instanceof Element)) return;
    const value = dragStartValue(frame.state.mode, axis, frame.state.values);
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    this.#drag = { id: event.pointerId, frame, axis, start: cursor(event, frame.canvas), value, last: value };
  }

  #move = (event: PointerEvent) => {
    const drag = this.#drag;
    if (!drag || drag.id !== event.pointerId) return;
    const { sight, bounds, state, canvas } = drag.frame;
    drag.last = dragValue(sight, bounds, state.mode, drag.axis, drag.value, drag.start, cursor(event, canvas));
    this.#draft = state.preview(state.gesture(drag.axis, drag.last));
    this.redraw();
    this.paint();
  };

  #end = (event: PointerEvent) => {
    const drag = this.#drag;
    if (!drag || drag.id !== event.pointerId) return;
    this.#move(event);
    if (this.#drag !== drag) return;
    const changed = Math.abs(drag.value - drag.last) > 1e-6;
    if (changed) this.#controls?.commitGesture(drag.frame.state.gesture(drag.axis, drag.last));
    this.cancel();
    this.paint();
  };

  #lost = (event: PointerEvent) => {
    if (event.pointerId !== this.#drag?.id) return;
    this.cancel();
    this.paint();
  };

  cancel() {
    if (!this.#drag) return false;
    this.#drag = this.#draft = undefined;
    this.redraw();
    return true;
  }

  dispose() {
    this.view.removeEventListener("viewport-camera", this.paint);
    this.cancel();
    render(nothing, this.element);
  }
}
