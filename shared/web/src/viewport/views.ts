import { html, svg } from "lit";
import { axes, type Camera, HOME, type StandardView, standardView, VIEWS } from "./camera";
import type { SceneResult } from "./scene";
import type { RenderStatus } from "./viewport";

const labels: Record<StandardView, string> = {
  "3d": "3D view",
  top: "Top",
  front: "Front",
  right: "Right",
  back: "Back",
  left: "Left",
  bottom: "Bottom",
};

export function viewOptions(camera: Camera, choose: (view: StandardView) => void) {
  const buttons = VIEWS.map((view, index) => {
    const current = camera.angles === standardAngles(view);
    return html`
      <button type="button" class="viewport-view-option" aria-current=${current ? "true" : "false"}
        @click=${() => choose(view)}>${labels[view]}${current ? " · Current" : ""}
        <kbd class="viewport-view-key" aria-hidden="true">${index}</kbd>
      </button>`;
  });
  return html`<div class="viewport-view-options" role="group" aria-label="Standard views">${buttons}</div>`;
}

// Compare the stable angle tuple from the standard view, not a rounded screen projection.
const standardAngles = (view: StandardView) => standardView(HOME, view).angles;

export function viewNotice(renderer: RenderStatus, scene: SceneResult) {
  if (renderer === "unavailable") return "3D preview is unavailable.";
  if (scene === "invalid") return "This geometry can’t be shown.";
  if (scene === "too-large") return "This model is too large to show here.";
  return "";
}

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

export function viewControlsHelp() {
  return html`<dialog class="viewport-view-dialog" aria-label="View controls">
    <h2 class="viewport-view-heading">View controls</h2>
    <p class="viewport-view-intro">Camera moves never edit the model.</p>
    <dl class="viewport-view-instructions">
      <dt>Mouse</dt><dd class="viewport-view-description">Drag to orbit. Middle-drag to pan. Scroll to zoom.</dd>
      <dt>Trackpad</dt><dd class="viewport-view-description">Drag to orbit. Slide two fingers to pan. Pinch to zoom.</dd>
      <dt>Keyboard</dt><dd class="viewport-view-description">Focus the view. Arrows orbit, Shift + arrows pan, and + / − zoom. V opens Views.</dd>
      <dt>Views and fit</dt><dd class="viewport-view-description">0 resets to 3D. 1 Top, 2 Front, 3 Right, 4 Back, 5 Left, 6 Bottom. Z fits at the current angle.</dd>
    </dl>
    <form method="dialog" class="viewport-view-close">
      <button type="submit" data-action="primary">Close</button>
    </form>
  </dialog>`;
}
