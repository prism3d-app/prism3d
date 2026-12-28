import { html, svg } from "lit";
import { axes, type Camera, HOME, type StandardView, standardView, VIEWS } from "./camera";

const labels: Record<StandardView, string> = {
  "3d": "3D view",
  top: "Top",
  front: "Front",
  right: "Right",
  back: "Back",
  left: "Left",
  bottom: "Bottom",
};

export function viewButtons(camera: Camera, choose: (view: StandardView) => void) {
  return VIEWS.map((view, index) => {
    const current = camera.angles === standardAngles(view);
    return html`
      <button type="button" class="viewport-view-option" aria-current=${current ? "true" : "false"}
        @click=${() => choose(view)}>${labels[view]}${current ? " · Current" : ""}
        <kbd class="viewport-view-key" aria-hidden="true">${index}</kbd>
      </button>`;
  });
}

// Compare the stable angle tuple from the standard view, not a rounded screen projection.
const standardAngles = (view: StandardView) => standardView(HOME, view).angles;

export function compass(camera: Camera) {
  const [right, up] = axes(camera.angles);
  return svg`<svg class="viewport-view-compass" width="72" height="70" viewBox="0 0 72 70" aria-hidden="true">
    ${(["X", "Y", "Z"] as const).map((name, index) => {
      const x = right[index] ?? 0;
      const y = -(up[index] ?? 0);
      if (Math.hypot(x, y) < 0.1) return null;
      return svg`<line class=${`viewport-view-axis-${name}`} x1="36" y1="35" x2=${36 + 25 * x} y2=${35 + 25 * y}/>
        <text class="viewport-view-axis-label" x=${36 + 33 * x} y=${35 + 33 * y}>${name}</text>`;
    })}
    <circle class="viewport-view-axis-label" cx="36" cy="35" r="2.5"/>
  </svg>`;
}
