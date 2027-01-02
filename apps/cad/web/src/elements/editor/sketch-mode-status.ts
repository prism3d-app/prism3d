import { html } from "lit";
import type { SketchMode } from "./sketch";
import { drawingStatus } from "./sketch-controls";
import { selectionStatus } from "./sketch-guide-modes";
import type { Drawing } from "./sketch-mode";
import { rectangleStatus } from "./sketch-workspace";

export function sketchModeStatus(mode: SketchMode | undefined, draft: Drawing | undefined) {
  if (mode?.phase === "links" || mode?.phase === "relations" || mode?.phase === "dimension" || mode?.phase === "move")
    return selectionStatus(mode);
  if (mode?.phase === "face")
    return html`<p class="cad-editor-selection">Selected flat face · ${mode.choice.label}</p>`;
  return drawingStatus(draft, mode?.phase === "draw" ? rectangleStatus(mode) : undefined);
}
