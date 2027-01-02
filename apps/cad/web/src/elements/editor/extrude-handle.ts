import { html, nothing } from "lit";
import { styleMap } from "lit/directives/style-map.js";
import type { extrusionGuide } from "./extrude-geometry";

type Handle = ReturnType<typeof extrusionGuide>["handle"];

interface Drag {
  readonly id: number;
  readonly x: number;
  readonly y: number;
  readonly depth: number;
  readonly handle: Handle;
}

const submitOnEnter = (submit: () => void) => (event: KeyboardEvent) => {
  if (event.key !== "Enter" || event.repeat) return;
  event.preventDefault();
  submit();
};

export class ExtrudeHandle {
  #drag: Drag | undefined;

  constructor(
    private readonly begin: () => boolean,
    private readonly move: (depth: number) => void,
    private readonly commit: (depth: number) => void,
    private readonly restore: () => void,
  ) {}

  reset() {
    this.#drag = undefined;
  }

  #start(event: PointerEvent, handle: Handle, depth: number) {
    const target = event.currentTarget;
    if (event.button !== 0 || this.#drag || !(target instanceof HTMLButtonElement)) return;
    if (!this.begin()) return;
    this.#drag = { id: event.pointerId, x: event.clientX, y: event.clientY, depth, handle };
    target.setPointerCapture(event.pointerId);
  }

  #at(event: PointerEvent) {
    const drag = this.#drag;
    if (drag?.id !== event.pointerId) return undefined;
    const { dx, dy, rate } = drag.handle;
    const travel = (event.clientX - drag.x) * dx + (event.clientY - drag.y) * dy;
    return { depth: drag.depth + travel * rate, moved: Math.abs(travel) >= 2 };
  }

  #moving = (event: PointerEvent) => {
    const next = this.#at(event);
    if (next?.moved) this.move(next.depth);
  };

  #release = (event: PointerEvent) => {
    const next = this.#at(event);
    if (!next) return;
    this.reset();
    if (next.moved) this.commit(next.depth);
    else this.restore();
  };

  #cancel = ({ pointerId }: PointerEvent) => {
    if (this.#drag?.id !== pointerId) return;
    this.reset();
    this.restore();
  };

  render(
    handle: Handle,
    depth: number,
    width: number,
    height: number,
    pending: boolean,
    submit: () => void,
    title = "Drag to set depth; release to extrude",
    side?: "Side 1" | "Side 2",
  ) {
    const { x, y, dx, dy } = handle;
    if (!this.#drag && (x < 0 || y < 0 || x > width || y > height)) return nothing;
    const style = styleMap({
      left: `${Math.max(0, Math.min(width, x))}px`,
      top: `${Math.max(0, Math.min(height, y))}px`,
      transform: `rotate(${Math.atan2(dy, dx)}rad)`,
      "--cad-extrude-unturn": `${-Math.atan2(dy, dx)}rad`,
    });
    return html`<button class="cad-editor-extrude-arrow" type="button" style=${style} ?disabled=${pending}
      aria-label=${side ? `${side} distance handle` : "Extrusion depth handle"} title=${title}
      @pointerdown=${(event: PointerEvent) => this.#start(event, handle, depth)}
      @pointermove=${this.#moving} @pointerup=${this.#release} @pointercancel=${this.#cancel}
      @lostpointercapture=${this.#cancel} @keydown=${submitOnEnter(submit)}>
      <svg viewBox="0 0 54 20" aria-hidden="true">
        <circle cx="3" cy="10" r="3" fill="currentColor" />
        <path d="M3 10H48" stroke="currentColor" stroke-width="3" />
        <path d="M37 0L54 10 37 20Z" fill="currentColor" />
      </svg>
      ${side ? html`<span class="cad-editor-extrude-handle-side" aria-hidden="true">${side}</span>` : nothing}
    </button>`;
  }
}
