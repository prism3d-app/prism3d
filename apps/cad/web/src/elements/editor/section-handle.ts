import type { Sight, Vector } from "@prism3d/shared/viewport";
import { html, nothing } from "lit";
import { styleMap } from "lit/directives/style-map.js";
import { along, handlePoint, planeOf, type Section } from "../../section/plane";

const ARROW_LENGTH = 64;
const MIN_PROJECTED_AXIS = 0.16;
const STEP_MULTIPLIER = 10;

export interface Handle {
  readonly x: number;
  readonly y: number;
  /** Direction of the arrow (toward the side that's removed). */
  readonly dx: number;
  readonly dy: number;
  /** Change of section distance in mm for a pixel moved along the arrow. */
  readonly rate: number;
}

export function handleAt(section: Section, center: Vector, sight: Sight): Handle {
  const point = handlePoint(section, center);
  const [x, y] = sight.place(point);
  const [a, b] = sight.place(along(point, planeOf(section).normal, 1));
  const length = Math.hypot(a - x, b - y);
  const sign = section.flipped ? 1 : -1;
  // Looking directly into a cut hides its normal. Drag vertically at that angle.
  if (length < sight.scale * MIN_PROJECTED_AXIS) return { x, y, dx: 0, dy: 1, rate: sign / sight.scale };
  return { x, y, dx: (a - x) / length, dy: (b - y) / length, rate: sign / length };
}

interface Drag {
  readonly id: number;
  readonly x: number;
  readonly y: number;
  readonly distance: number;
  readonly handle: Handle;
}

interface HandleActions {
  readonly move: (mm: number) => void;
  readonly unit: () => number;
}

export class SectionHandle {
  #drag: Drag | undefined;
  #frame: number | undefined;
  #next: number | undefined;

  constructor(private readonly actions: HandleActions) {}

  reset() {
    this.#drag = undefined;
    this.#clearFrame();
  }

  #clearFrame() {
    if (this.#frame !== undefined) cancelAnimationFrame(this.#frame);
    this.#frame = undefined;
    this.#next = undefined;
  }

  #start(event: PointerEvent, handle: Handle, distance: number) {
    const target = event.currentTarget;
    if (event.button !== 0 || this.#drag || !(target instanceof HTMLButtonElement)) return;
    this.#drag = { id: event.pointerId, x: event.clientX, y: event.clientY, distance, handle };
    target.setPointerCapture(event.pointerId);
  }

  #where(event: PointerEvent) {
    const drag = this.#drag;
    if (drag?.id !== event.pointerId) return undefined;
    const { dx, dy, rate } = drag.handle;
    return drag.distance + ((event.clientX - drag.x) * dx + (event.clientY - drag.y) * dy) * rate;
  }

  #move = (event: PointerEvent) => {
    const next = this.#where(event);
    if (next === undefined) return;
    this.#next = next;
    this.#frame ??= requestAnimationFrame(() => {
      if (this.#next !== undefined) this.actions.move(this.#next);
      this.#clearFrame();
    });
  };

  #release = (event: PointerEvent) => {
    const next = this.#where(event);
    if (next === undefined) return;
    this.reset();
    this.actions.move(next);
  };

  #cancel = ({ pointerId }: PointerEvent) => {
    if (this.#drag?.id !== pointerId) return;
    this.cancel();
  };

  cancel() {
    const drag = this.#drag;
    if (!drag) return false;
    this.reset();
    this.actions.move(drag.distance);
    return true;
  }

  #key(event: KeyboardEvent, distance: number) {
    const { key, shiftKey } = event;
    const direction = ["ArrowUp", "ArrowRight"].includes(key) ? 1 : -1;
    if (!["ArrowUp", "ArrowRight", "ArrowDown", "ArrowLeft"].includes(key)) return;
    event.preventDefault();
    this.actions.move(distance + direction * this.actions.unit() * (shiftKey ? STEP_MULTIPLIER : 1));
  }

  render(handle: Handle, distance: number, width: number, height: number) {
    const { x, y, dx, dy } = handle;
    if (!this.#drag && (x < 0 || y < 0 || x > width || y > height)) return nothing;
    const style = styleMap({
      left: `${Math.max(0, Math.min(width, x))}px`,
      top: `${Math.max(0, Math.min(height, y))}px`,
      transform: `rotate(${Math.atan2(dy, dx)}rad)`,
      width: `${ARROW_LENGTH}px`,
    });
    return html`<button class="cad-editor-section-arrow" type="button" style=${style}
      aria-label="Move section plane" title="Drag or use the arrow keys to move the cut"
      @pointerdown=${(event: PointerEvent) => this.#start(event, handle, distance)}
      @pointermove=${this.#move} @pointerup=${this.#release} @pointercancel=${this.#cancel} @lostpointercapture=${this.#cancel}
      @keydown=${(event: KeyboardEvent) => this.#key(event, distance)}>
      <svg class="cad-editor-section-arrow-glyph" viewBox="0 0 64 24" aria-hidden="true">
        <path d="M2 12H48" stroke="currentColor" stroke-width="3" stroke-linecap="round" />
        <path d="M48 3 63 12 48 21Z" fill="currentColor" />
      </svg>
    </button>`;
  }
}
