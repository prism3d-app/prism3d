import { html, nothing, svg } from "lit";
import type { EditorPlateId } from "../../open/editor-document";
import { partKey } from "../../open/part-placements";
import type { PreviewOccurrence } from "../../open/preview-selection";
import { partName } from "./part-dialogs";
import "./placement-overflow";
import { type PlacementInspectorActions, placementInspector } from "./placement-inspector";
import type { PlacementState } from "./placement-state";

export const tools = ["select", "move", "rotate", "scale", "lay-flat"] as const;
export type Tool = (typeof tools)[number];
const labels: Record<Tool, string> = {
  select: "Select",
  move: "Move",
  rotate: "Rotate",
  scale: "Scale",
  "lay-flat": "Lay on Face",
};

export function selectionSummary(plate: EditorPlateId | undefined, selected: readonly PreviewOccurrence[]) {
  const first = selected[0];
  if (!first) return;
  return {
    selectionTitle: partName({ name: first.name, index: first.part.index, ref: first.part }),
    selectionCount: selected.length,
    selectionKey: `${plate ?? ""}/${selected.map(({ part }) => partKey(part)).join(",")}`,
  };
}

export function placementPanel(
  mode: Exclude<Tool, "lay-flat">,
  summary: ReturnType<typeof selectionSummary>,
  state: PlacementState | undefined,
  hasParts: boolean,
  actions: PlacementInspectorActions,
) {
  if (!summary && mode !== "select" && hasParts) {
    return html`<div class="slicer-page-placement-overlay">
      <p class="slicer-page-notice" role="status">Select a part to ${mode}.</p>
    </div>`;
  }
  if (!summary || !state) return nothing;
  const view = { ...summary, values: state.values };
  return html`<div class="slicer-page-placement-overlay">${placementInspector(
    state.mode === "scale"
      ? { ...view, mode: state.mode, dimensionsMm: state.dimensionsMm, uniform: state.uniform }
      : { ...view, mode: state.mode },
    actions,
  )}</div>`;
}

export function selectionButton(
  name: string,
  selected: boolean,
  enabled: boolean,
  choose: (event: MouseEvent) => void,
  description?: string,
) {
  return html`<button type="button" class="slicer-page-part-select" aria-label=${`Select ${name}`}
    aria-describedby=${description ?? nothing} aria-pressed=${selected} ?disabled=${!enabled} @click=${choose}>
    <span aria-hidden="true">${selected ? "●" : "○"}</span> <bdi>${name}</bdi></button>`;
}

const layIcon = svg`<svg class="slicer-page-tool-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false"
  fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
  <path d="M4 19h16M12 4v9m0 0-3.5-3.5M12 13l3.5-3.5"></path></svg>`;

export function placementToolbar(mode: Tool, choose: (tool: Tool, event: Event) => void, extra?: unknown) {
  return html`<slicer-placement-tools class="slicer-page-placement-tools" role="group" aria-label="Part placement">
    ${tools.map(
      (tool) => html`<button type="button" class="chip slicer-page-placement-toggle" aria-pressed=${mode === tool}
      data-placement-tool=${tool} aria-keyshortcuts=${tool === "lay-flat" ? "F" : nothing}
      @click=${(event: Event) => choose(tool, event)}>
      ${tool === "lay-flat" ? layIcon : nothing}<span>${labels[tool]}</span></button>`,
    )}${extra}<button type="button" class="chip slicer-page-placement-toggle" data-placement-more hidden
      aria-haspopup="menu" aria-expanded="false" aria-controls="placement-more">More</button>
    <div class="slicer-page-placement-menu" id="placement-more" data-placement-menu role="menu" aria-label="More placement actions" hidden></div>
  </slicer-placement-tools>`;
}
