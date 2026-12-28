import type { ViewportBox } from "@prism3d/shared/viewport";
import type { ViewportView } from "@prism3d/shared/viewport-view";
import { html, nothing } from "lit";
import { styleMap } from "lit/directives/style-map.js";
import type { InspectionAppearance } from "../../section/appearance";
import { pickBox } from "../../select/box";
import type { Picked } from "../../select/parts";
import type { Selection } from "../../select/selection";
import "./selection-box.css";

/** Keep large drawings responsive during the drag. The final selection always uses all geometry. */
const PREVIEW_TRIANGLES = 40_000;
const NO_PARTS: readonly Picked[] = [];

export const crossesBox = ({ from, to }: ViewportBox) => from.x > to.x;

export function boxParts(view: ViewportView, selection: Selection, box: ViewportBox, appearance: InspectionAppearance) {
  const sight = view.sight;
  const canvas = view.querySelector("canvas");
  if (!sight || !canvas) return NO_PARTS;
  const { models, wanted } = selection;
  const triangles = () =>
    models.reduce((sum, { mesh, isHidden }) => sum + (isHidden ? 0 : mesh.triangles.length / 3), 0);
  if (!box.done && triangles() > PREVIEW_TRIANGLES) return NO_PARTS;
  // Pointer capture can end a drag outside the canvas; do not pick parts outside the view.
  const inside = ({ x, y }: ViewportBox["to"]) => ({
    x: Math.max(0, Math.min(canvas.clientWidth, x)),
    y: Math.max(0, Math.min(canvas.clientHeight, y)),
  });
  return pickBox(models, sight, inside(box.from), inside(box.to), wanted, appearance);
}

export function boxView(box: ViewportBox | undefined) {
  if (!box) return nothing;
  const { from, to } = box;
  const style = styleMap({
    left: `${Math.min(from.x, to.x)}px`,
    top: `${Math.min(from.y, to.y)}px`,
    width: `${Math.abs(to.x - from.x)}px`,
    height: `${Math.abs(to.y - from.y)}px`,
  });
  return html`<div class="cad-editor-selection-box" ?data-crossing=${crossesBox(box)} style=${style} aria-hidden="true"></div>`;
}
