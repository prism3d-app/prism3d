import type { ViewportView } from "@prism3d/shared/viewport-view";
import { html, nothing, svg } from "lit";
import { styleMap } from "lit/directives/style-map.js";
import type { Point } from "../../engine/engine";
import type { AngleDraft } from "./revolve-draft";

type Position = { readonly x: number; readonly y: number; readonly radius: number };
const RAD = Math.PI / 180;
const bound = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));

function center(view: ViewportView, draft: AngleDraft): Position | undefined {
  const canvas = view.querySelector("canvas");
  if (!canvas || !view.sight) return undefined;
  const { clientWidth: w, clientHeight: h } = canvas;
  const left = view.insets.left ?? 0;
  if (w - left < 120 || h < 120) return undefined;
  const radius = bound(Math.min(w - left, h) / 5, 42, 84);
  const line = draft.axis.line;
  const mid: Point | undefined = line && [
    (line.from[0] + line.to[0]) / 2,
    (line.from[1] + line.to[1]) / 2,
    (line.from[2] + line.to[2]) / 2,
  ];
  const [x, y] = mid ? view.sight.place(mid) : [(w + left) / 2, h / 2];
  return {
    x: bound(x, left + radius + 12, w - radius - 12),
    y: bound(y, radius + 12, h - radius - 12),
    radius,
  };
}

/** The screen-space arc controls the angle; it is not a geometry or picking result. */
export class RevolveHandle {
  #drag:
    | {
        readonly pointer: number;
        readonly cx: number;
        readonly cy: number;
        last: number;
        angle: number;
        moved: boolean;
      }
    | undefined;

  constructor(
    private readonly begin: () => void,
    private readonly change: (angle: number) => void,
    private readonly commit: () => void,
    private readonly restore: () => void,
  ) {}

  reset() {
    this.#drag = undefined;
  }

  #start(event: PointerEvent, { x, y }: Position, view: ViewportView, angle: number) {
    const target = event.currentTarget;
    const rect = view.querySelector("canvas")?.getBoundingClientRect();
    if (event.button !== 0 || this.#drag || !rect || !(target instanceof HTMLButtonElement)) return;
    const cx = rect.left + x;
    const cy = rect.top + y;
    this.begin();
    this.#drag = {
      pointer: event.pointerId,
      cx,
      cy,
      last: Math.atan2(event.clientY - cy, event.clientX - cx),
      angle,
      moved: false,
    };
    target.setPointerCapture(event.pointerId);
  }

  #move = (event: PointerEvent) => {
    const drag = this.#drag;
    if (!drag || drag.pointer !== event.pointerId) return;
    const at = Math.atan2(event.clientY - drag.cy, event.clientX - drag.cx);
    const change = Math.atan2(Math.sin(at - drag.last), Math.cos(at - drag.last)) / RAD;
    if (!drag.moved && Math.abs(change) < 1) return;
    drag.moved = true;
    drag.last = at;
    drag.angle = bound(drag.angle + change, 1, 360);
    this.change(Math.round(drag.angle));
  };

  #end = (event: PointerEvent) => {
    if (this.#drag?.pointer !== event.pointerId) return;
    this.#move(event);
    const moved = this.#drag.moved;
    this.reset();
    if (moved) this.commit();
  };

  #cancel = ({ pointerId }: PointerEvent) => {
    if (this.#drag?.pointer !== pointerId) return;
    this.reset();
    this.restore();
  };

  render(view: ViewportView | undefined, draft: AngleDraft, angle: number, pending: boolean) {
    const at = view && center(view, draft);
    if (!at) return nothing;
    const { x, y, radius } = at;
    const sweep = Math.min(359.99, angle);
    const arc = (degrees: number) => [x + radius * Math.sin(degrees * RAD), y - radius * Math.cos(degrees * RAD)];
    const [hx, hy] = arc(sweep);
    return html`
      ${svg`<svg class="cad-editor-extrude-guide" aria-hidden="true">
        <path class="cad-editor-revolve-arc" d=${`M ${x} ${y - radius} A ${radius} ${radius} 0 ${sweep > 180 ? 1 : 0} 1 ${hx} ${hy}`} />
      </svg>`}
      <button type="button" class="cad-editor-revolve-handle" aria-label="Revolve angle handle"
        title="Drag to set the angle; release to commit" ?disabled=${pending}
        style=${styleMap({ left: `${hx}px`, top: `${hy}px`, transform: `rotate(${sweep}deg)` })}
        @pointerdown=${(event: PointerEvent) => this.#start(event, at, view, angle)}
        @pointermove=${this.#move} @pointerup=${this.#end}
        @pointercancel=${this.#cancel} @lostpointercapture=${this.#cancel}
        @click=${(event: MouseEvent) => {
          if (event.detail === 0) this.commit();
        }}>
        ${svg`<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M3 6l18 6-18 6z"/></svg>`}
      </button>`;
  }
}
