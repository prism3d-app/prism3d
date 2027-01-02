import { html, nothing } from "lit";
import type { EditorPlateId } from "../../open/editor-document";
import { partKey } from "../../open/part-placements";
import type { PreviewOccurrence } from "../../open/preview-selection";
import { partName } from "./part-dialogs";
import { placementIcon } from "./placement-icons";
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
    part: selected.length === 1 ? first.part : undefined,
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
      <p class="slicer-page-notice slicer-page-select-prompt" role="status">Select a part to ${mode}.
        <button type="button" class="chip" @click=${actions.close}>Done</button>
      </p>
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

export function placementToolbar(mode: Tool, choose: (tool: Tool, event: Event) => void, extra?: unknown) {
  return html`<slicer-placement-tools class="slicer-page-placement-tools" role="group" aria-label="Part placement">
    ${tools.map(
      (tool) => html`<button type="button" class="chip slicer-page-placement-toggle" aria-pressed=${mode === tool}
      data-placement-tool=${tool} aria-keyshortcuts=${tool === "lay-flat" ? "F" : nothing}
      @click=${(event: Event) => choose(tool, event)}>
      ${placementIcon(tool)}<span>${labels[tool]}</span></button>`,
    )}${extra}<button type="button" class="chip slicer-page-placement-toggle" data-placement-more hidden
      aria-expanded="false" aria-controls="placement-more">${placementIcon("more")}<span>More</span></button>
    <div class="slicer-page-placement-menu" id="placement-more" data-placement-menu hidden></div>
  </slicer-placement-tools>`;
}
